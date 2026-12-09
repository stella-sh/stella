import {
  APP_SOURCE_RELEASES_PATH,
  type AppSourceReleaseFrame,
} from "@stella/contracts/backend/app-source";
import {
  SOCKET_KEEPALIVE_PING,
  SOCKET_KEEPALIVE_PONG,
} from "@stella/contracts/backend/protocol";
import { REQUEST_BUDGET_MS } from "@stella/contracts/request-deadline";
import { steadyNow } from "@stella/contracts/server-clock";
import { registerHibernateHold, takeHibernateCarry } from "@stella/node-shared/shared/hibernate-holds";

const PING_INTERVAL_MS = 30_000;
const SILENCE_LIMIT_MS = 2 * PING_INTERVAL_MS + 5_000;
const PROBE_ANSWER_MS = 5_000;
const MIN_RECONNECT_MS = 1_000;
const MAX_RECONNECT_MS = 5 * 60_000;
const HIBERNATE_KEY = "release-channel";

type CarriedReleaseSocket = { sockets: Array<{ handle: number; url: string }>; baseUrl: string };
type EngineWebSocket = WebSocket & { carry?(): boolean; _id?: number };
type EngineWebSocketClass = { adopt?(handle: number, url: string): WebSocket | null };

export type ReleaseChannelOptions = {
  onPublished: (version: string | null, versions: { [branch: string]: string | null } | null) => void;
  log: (event: string, data?: Record<string, unknown>) => void;
};

export class ReleaseChannel {
  private readonly options: ReleaseChannelOptions;
  private baseUrl: string | null = null;
  private socket: WebSocket | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private probeTimer: NodeJS.Timeout | null = null;
  private connectTimer: NodeJS.Timeout | null = null;
  private heardAt = 0;
  private attempt = 0;
  private reconnectAt = 0;
  private readonly dropHold: () => void;

  constructor(options: ReleaseChannelOptions) {
    this.options = options;
    this.dropHold = registerHibernateHold({
      key: HIBERNATE_KEY,
      blocker: () => this.hibernateBlocker(),
      wakeAt: () => (this.reconnectTimer ? this.reconnectAt : null),
      carry: () => this.carryForHibernate(),
      aborted: () => {
        if (this.socket?.readyState === WebSocket.OPEN) this.startPing(this.socket);
      },
    });
  }

  follow(baseUrl: string | null) {
    const next = baseUrl ? baseUrl.replace(/\/+$/, "") : null;
    if (next === this.baseUrl) return;
    this.baseUrl = next;
    this.attempt = 0;
    this.close();
    if (next && !this.adoptCarried(next)) this.connect();
  }

  private adoptCarried(baseUrl: string): boolean {
    const carried = takeHibernateCarry(HIBERNATE_KEY) as CarriedReleaseSocket | undefined;
    const held = carried?.sockets[0];
    if (!held || carried.baseUrl !== baseUrl || this.socket) return false;
    const socket = (WebSocket as unknown as EngineWebSocketClass).adopt?.(held.handle, held.url) ?? null;
    if (!socket) return false;
    this.socket = socket;
    this.wire(socket);
    this.heardAt = steadyNow();
    this.startPing(socket);
    return true;
  }

  private carryForHibernate(): CarriedReleaseSocket | undefined {
    const socket = this.socket as EngineWebSocket | null;
    const baseUrl = this.baseUrl;
    if (!socket || !baseUrl || socket.readyState !== WebSocket.OPEN || typeof socket._id !== "number" || socket.carry?.() !== true) return undefined;
    return { sockets: [{ handle: socket._id, url: socket.url }], baseUrl };
  }

  private hibernateBlocker(): string | null {
    if (this.socket?.readyState === WebSocket.CONNECTING) return "connecting";
    if (this.probeTimer) return "probing";
    return null;
  }

  dispose() {
    this.dropHold();
    this.baseUrl = null;
    this.close();
  }

  private connect() {
    const baseUrl = this.baseUrl;
    if (!baseUrl || this.socket) return;
    const url = `${baseUrl.replace(/^http/, "ws")}${APP_SOURCE_RELEASES_PATH}`;
    let socket: WebSocket;
    try {
      socket = new WebSocket(url);
    } catch (error) {
      this.options.log("app-source.release-channel-failed", {
        message: error instanceof Error ? error.message : String(error),
      });
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;
    this.connectTimer = setTimeout(() => {
      this.connectTimer = null;
      if (this.socket !== socket || socket.readyState !== WebSocket.CONNECTING) return;
      this.socket = null;
      this.options.log("app-source.release-channel-failed", {
        message: "connect timed out",
      });
      try {
        socket.close();
      } catch {}
      this.scheduleReconnect();
    }, REQUEST_BUDGET_MS.connect);
    this.connectTimer.unref?.();
    socket.onopen = () => {
      this.clearConnectTimer();
      this.heardAt = steadyNow();
      this.startPing(socket);
    };
    this.wire(socket);
  }

  private wire(socket: WebSocket) {
    socket.onmessage = (event) => {
      this.heardAt = steadyNow();
      if (event.data === SOCKET_KEEPALIVE_PONG) return;
      let frame: AppSourceReleaseFrame | null = null;
      try {
        frame = JSON.parse(String(event.data)) as AppSourceReleaseFrame;
      } catch {
        return;
      }
      if (frame?.t !== "published") return;
      this.attempt = 0;
      const sha = (value: unknown) =>
        typeof value === "string" && /^[0-9a-f]{40,64}$/.test(value) ? value : null;
      const versions =
        frame.versions && typeof frame.versions === "object"
          ? Object.fromEntries(Object.entries(frame.versions).map(([branch, tip]) => [branch, sha(tip)]))
          : null;
      this.options.onPublished(sha(frame.version), versions);
    };
    socket.onclose = (event) => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.clearConnectTimer();
      this.stopPing();
      this.options.log("app-source.release-channel-closed", {
        code: event.code,
      });
      this.scheduleReconnect();
    };
    socket.onerror = () => {};
  }

  private startPing(socket: WebSocket) {
    this.stopPing();
    const engineSocket = socket as WebSocket & { keepalive?(intervalMs: number, text: string, options?: { pong?: string; silenceMs?: number; onSilent?: () => void }): void };
    if (engineSocket.keepalive) {
      engineSocket.keepalive(PING_INTERVAL_MS, SOCKET_KEEPALIVE_PING, { pong: SOCKET_KEEPALIVE_PONG, silenceMs: SILENCE_LIMIT_MS, onSilent: () => this.probe(socket) });
      return;
    }
    this.pingTimer = setInterval(() => {
      if (steadyNow() - this.heardAt > SILENCE_LIMIT_MS) this.probe(socket);
      try {
        socket.send(SOCKET_KEEPALIVE_PING);
      } catch {}
    }, PING_INTERVAL_MS);
    this.pingTimer.unref?.();
  }

  private probe(socket: WebSocket) {
    if (this.probeTimer) return;
    const askedAt = steadyNow();
    this.probeTimer = setTimeout(() => {
      this.probeTimer = null;
      if (this.socket !== socket || this.heardAt >= askedAt) return;
      this.socket = null;
      this.stopPing();
      try {
        socket.close();
      } catch {}
      this.scheduleReconnect();
    }, PROBE_ANSWER_MS);
    this.probeTimer.unref?.();
  }

  private clearConnectTimer() {
    if (this.connectTimer) clearTimeout(this.connectTimer);
    this.connectTimer = null;
  }

  private stopPing() {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
    if (this.probeTimer) clearTimeout(this.probeTimer);
    this.probeTimer = null;
  }

  private scheduleReconnect() {
    if (!this.baseUrl || this.reconnectTimer) return;
    const base = Math.min(MAX_RECONNECT_MS, MIN_RECONNECT_MS * 2 ** this.attempt);
    this.attempt += 1;
    const delay = base / 2 + Math.random() * (base / 2);
    this.reconnectAt = Date.now() + delay;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private close() {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.clearConnectTimer();
    this.stopPing();
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      try {
        socket.close();
      } catch {}
    }
  }
}
