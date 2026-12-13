import type { HeldSocketEvent, HeldSocketOp, RuntimeSleepTicket } from "@stella/contracts/protocol/runtime-client";
import { SOCKET_KEEPALIVE_PING, SOCKET_KEEPALIVE_PONG } from "@stella/contracts/backend/protocol";
import { DEVICE_PRESENCE_PING_INTERVAL_MS } from "@stella/contracts/turn-plane/placement";
import { forkInterval, type HostTimerHandle } from "./effect-runtime.js";

const SILENCE_MS = 3 * DEVICE_PRESENCE_PING_INTERVAL_MS + 2_000;
const MAX_PENDING_EVENTS = 512;
const RECONCILE_CLOSE_CODE = 4001;

export type PresenceSink = (events: HeldSocketEvent[]) => Promise<"delivered" | "not-admitted">;

type HeldSocket = { socket: WebSocket; heardAt: number };

/** A presence socket the engine kept open while the host VM hibernated: the next generation adopts it by its native handle. */
export type CarriedPresenceSocket = { id: string; handle: number; url: string; protocol: string };

type EngineWebSocket = WebSocket & {
  _id?: number;
  carry?(): boolean;
  keepalive?(intervalMs: number, text: string, options?: { pong?: string; silenceMs?: number }): void;
};
type EngineWebSocketClass = { adopt?(handle: number, url: string, protocol?: string): WebSocket | null };

const textOf = (data: unknown): string => {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(data);
  if (data instanceof Uint8Array) return new TextDecoder().decode(data);
  return String(data);
};

export class PresenceKeeper {
  private readonly sockets = new Map<string, HeldSocket>();
  private pending: HeldSocketEvent[] = [];
  private sink: PresenceSink | null = null;
  private inFlight: HeldSocketEvent[] | null = null;
  private flushQueued = false;
  private wakeWhileAsleep: ((reason: string) => void) | null = null;
  private keepaliveTimer: HostTimerHandle | null = null;

  get heldIds(): string[] {
    return [...this.sockets.keys()];
  }

  get pendingEvents(): number {
    return this.pending.length + (this.inFlight?.length ?? 0);
  }

  /** Hands the open sockets to the engine for a hibernation: it pings them and drops pongs itself, and any other frame, a
   * close or silence wakes the host. Sockets it cannot carry close (the worker reconciles them on wake). */
  carryForHibernate(): CarriedPresenceSocket[] {
    const carried: CarriedPresenceSocket[] = [];
    for (const [id, held] of [...this.sockets]) {
      const socket = held.socket as EngineWebSocket;
      if (socket.readyState === WebSocket.OPEN && typeof socket._id === "number" && socket.carry?.()) {
        socket.keepalive?.(DEVICE_PRESENCE_PING_INTERVAL_MS, SOCKET_KEEPALIVE_PING, { pong: SOCKET_KEEPALIVE_PONG, silenceMs: SILENCE_MS });
        carried.push({ id, handle: socket._id, url: socket.url, protocol: socket.protocol });
      } else {
        this.sockets.delete(id);
        try {
          held.socket.close(RECONCILE_CLOSE_CODE, "presence_not_carried");
        } catch {}
      }
    }
    return carried;
  }

  adoptCarried(carried: CarriedPresenceSocket[]): void {
    const Class = globalThis.WebSocket as unknown as EngineWebSocketClass;
    for (const c of carried) {
      const socket = Class.adopt?.(c.handle, c.url, c.protocol);
      if (!socket) {
        this.emit({ id: c.id, kind: "close", code: 1006, reason: "presence_not_adopted" });
        continue;
      }
      (socket as EngineWebSocket).keepalive?.(0, "");
      socket.binaryType = "arraybuffer";
      this.wire(c.id, { socket, heardAt: Date.now() });
    }
  }

  handle(op: HeldSocketOp): void {
    switch (op.op) {
      case "open":
        this.open(op.id, op.url, op.protocols);
        return;
      case "send": {
        const held = this.sockets.get(op.id);
        if (!held || held.socket.readyState !== WebSocket.OPEN) {
          throw new Error("The presence socket is not open.");
        }
        held.socket.send(op.data);
        return;
      }
      case "close": {
        const held = this.sockets.get(op.id);
        if (!held) return;
        this.sockets.delete(op.id);
        try {
          held.socket.close(op.code ?? 1000, op.reason);
        } catch {
          held.socket.close();
        }
        return;
      }
    }
  }

  setSink(sink: PresenceSink | null): void {
    this.sink = sink;
    this.queueFlush();
  }

  sleep(wake: (reason: string) => void): void {
    this.wakeWhileAsleep = wake;
    this.keepaliveTimer?.cancel();
    this.keepaliveTimer = forkInterval(DEVICE_PRESENCE_PING_INTERVAL_MS, () => this.keepAlive());
    if (this.pending.length > 0) wake("presence:pending");
  }

  awake(): void {
    this.wakeWhileAsleep = null;
    this.keepaliveTimer?.cancel();
    this.keepaliveTimer = null;
    this.queueFlush();
  }

  closeAll(reason: string): void {
    this.keepaliveTimer?.cancel();
    this.keepaliveTimer = null;
    this.wakeWhileAsleep = null;
    for (const [id, held] of [...this.sockets]) {
      this.sockets.delete(id);
      try {
        held.socket.close(1000, reason);
      } catch {
      }
    }
    this.pending = [];
    this.inFlight = null;
  }

  private reconcile(ids: Iterable<string>, reason: string): void {
    for (const id of new Set(ids)) {
      const held = this.sockets.get(id);
      if (!held) continue;
      try {
        held.socket.close(RECONCILE_CLOSE_CODE, reason);
      } catch {
        held.socket.close();
      }
    }
  }

  private open(id: string, url: string, protocols: string[]): void {
    const socket = new WebSocket(url, protocols);
    socket.binaryType = "arraybuffer";
    this.wire(id, { socket, heardAt: Date.now() });
  }

  private wire(id: string, held: HeldSocket): void {
    const socket = held.socket;
    this.sockets.set(id, held);
    socket.onopen = () => {
      held.heardAt = Date.now();
      this.emit({ id, kind: "open" });
    };
    socket.onmessage = (event) => {
      held.heardAt = Date.now();
      const data = textOf(event.data);
      if (this.wakeWhileAsleep && data === SOCKET_KEEPALIVE_PONG) return;
      this.emit({ id, kind: "message", data });
    };
    socket.onerror = () => {
      this.emit({ id, kind: "error", message: "The presence socket reported an error." });
    };
    socket.onclose = (event) => {
      if (this.sockets.get(id) === held) this.sockets.delete(id);
      this.emit({ id, kind: "close", code: event.code, reason: event.reason });
    };
  }

  private keepAlive(): void {
    const now = Date.now();
    for (const held of this.sockets.values()) {
      if (held.socket.readyState !== WebSocket.OPEN) continue;
      if (now - held.heardAt > SILENCE_MS) {
        this.wakeWhileAsleep?.("presence:silent");
        return;
      }
      try {
        held.socket.send(SOCKET_KEEPALIVE_PING);
      } catch {
        this.wakeWhileAsleep?.("presence:send-failed");
        return;
      }
    }
  }

  private emit(event: HeldSocketEvent): void {
    this.pending.push(event);
    if (this.pending.length > MAX_PENDING_EVENTS) {
      const ids = this.pending.filter((pending) => pending.kind === "message").map((pending) => pending.id);
      this.pending = this.pending.filter((pending) => pending.kind !== "message");
      this.reconcile(ids, "presence_backlog");
    }
    if (this.wakeWhileAsleep) {
      this.wakeWhileAsleep(`presence:${event.kind}`);
      return;
    }
    this.queueFlush();
  }

  private queueFlush(): void {
    if (this.flushQueued || this.inFlight || !this.sink || this.wakeWhileAsleep || this.pending.length === 0) return;
    this.flushQueued = true;
    queueMicrotask(() => {
      this.flushQueued = false;
      const sink = this.sink;
      if (!sink || this.inFlight || this.wakeWhileAsleep || this.pending.length === 0) return;
      const batch = this.pending;
      this.pending = [];
      this.inFlight = batch;
      void sink(batch).then(
        (outcome) => {
          if (this.inFlight !== batch) return;
          this.inFlight = null;
          if (outcome === "not-admitted") {
            this.pending = [...batch, ...this.pending];
            return;
          }
          this.queueFlush();
        },
        () => {
          if (this.inFlight !== batch) return;
          this.inFlight = null;
          this.reconcile(batch.filter((event) => event.kind === "message").map((event) => event.id), "presence_delivery_uncertain");
          this.queueFlush();
        },
      );
    });
  }
}

export type RuntimeTarget = { dir: string; sourceDir: string };

export type RuntimeSleepRecord = {
  target?: RuntimeTarget;
  keeper: PresenceKeeper;
  asleep: RuntimeSleepTicket | null;
  health: Record<string, unknown> | null;
  healthCheck: unknown;
};

const RECORDS_KEY = Symbol.for("stella.runtime.sleep-records");

export const runtimeSleepRecord = (stellaAppDir: string): RuntimeSleepRecord => {
  const scope = globalThis as unknown as Record<symbol, Map<string, RuntimeSleepRecord> | undefined>;
  const records = (scope[RECORDS_KEY] ??= new Map<string, RuntimeSleepRecord>());
  let record = records.get(stellaAppDir);
  if (!record) {
    record = { keeper: new PresenceKeeper(), asleep: null, health: null, healthCheck: null };
    records.set(stellaAppDir, record);
  }
  return record;
};