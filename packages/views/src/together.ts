import {
  TOGETHER_CLOSE,
  TOGETHER_PING,
  TOGETHER_PONG,
  type TogetherClientMessage,
  type TogetherPerson,
  type TogetherServerMessage,
} from "@stella/contracts/backend/together";
import type { ViewStorageRemote, ViewStorageState, ViewStorageWrite, ViewStorageWritten } from "./storage-sync";

export type TogetherConnection = "connecting" | "open" | "lost" | "ended" | "full";
export type TogetherSnapshot = { connection: TogetherConnection; you: string | null; people: readonly TogetherPerson[] };

const RETRY_MIN_MS = 800;
const RETRY_MAX_MS = 20_000;
const PING_MS = 25_000;
const SILENT_MS = 60_000;
const WRITE_WAIT_MS = 20_000;
const WRITE_GAP_MS = 120;

type Waiting = { resolve(written: ViewStorageWritten): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> };

const later = (message: string) => Object.assign(new Error(message), { code: "UNAVAILABLE", retryable: true });

/** One person's place in an App used together: who is here, and the App's one shared set of saved values. */
export class TogetherRoom {
  private socket: WebSocket | null = null;
  private state: { seq: number; values: Record<string, unknown> } | null = null;
  private view: TogetherSnapshot = { connection: "connecting", you: null, people: [] };
  private listeners = new Set<() => void>();
  private watchers = new Set<(state: ViewStorageState) => void>();
  private writes = new Map<number, Waiting>();
  private nextWrite = 1;
  private lastWriteAt = 0;
  private retryMs = RETRY_MIN_MS;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private heardAt = 0;
  private closed = false;

  constructor(
    /** Asked again before each connection: the owner's address holds a ticket that works once. */
    private readonly address: () => string | Promise<string>,
    private name: string | null,
    private readonly onReload: () => void = () => {},
  ) {
    void this.connect();
  }

  snapshot = (): TogetherSnapshot => this.view;

  /** The shared values as this person has them now, so the App never starts from an empty copy. */
  saved = (): { seq: number; values: Record<string, unknown> } | null => (this.state ? { seq: this.state.seq, values: { ...this.state.values } } : null);

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  rename(name: string): void {
    this.name = name;
    this.send({ t: "name", name });
  }

  retryNow = (): void => {
    if (!this.retryTimer) return;
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
    void this.connect();
  };

  close(): void {
    this.closed = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.drop();
  }

  readonly remote: ViewStorageRemote = {
    write: (args) => this.write(args),
    watch: (viewId, onValue) => {
      const watcher = (state: ViewStorageState) => onValue({ ...state, viewId });
      this.watchers.add(watcher);
      if (this.state) watcher(this.stateFor());
      return () => this.watchers.delete(watcher);
    },
  };

  private stateFor = (): ViewStorageState => ({ viewId: "", seq: this.state!.seq, values: { ...this.state!.values }, merges: true });

  private async write(args: ViewStorageWrite): Promise<ViewStorageWritten> {
    const wait = this.lastWriteAt + WRITE_GAP_MS - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    this.lastWriteAt = Date.now();
    const id = this.nextWrite++;
    return await new Promise<ViewStorageWritten>((resolve, reject) => {
      if (this.view.connection !== "open" || !this.send({ t: "write", id, changes: args.changes, ...(args.clear ? { clear: true } : {}) })) return reject(Object.assign(later("Not connected."), { unsent: true }));
      const timer = setTimeout(() => {
        this.writes.delete(id);
        reject(later("The change wasn't answered."));
      }, WRITE_WAIT_MS);
      this.writes.set(id, { resolve, reject, timer });
    });
  }

  private send(message: TogetherClientMessage): boolean {
    if (this.socket?.readyState !== 1) return false;
    this.socket.send(JSON.stringify(message));
    return true;
  }

  private show(next: Partial<TogetherSnapshot>): void {
    this.view = { ...this.view, ...next };
    for (const listener of [...this.listeners]) listener();
  }

  private async connect(): Promise<void> {
    if (this.closed || this.socket) return;
    let socket: WebSocket;
    try {
      const url = new URL(await this.address());
      if (this.name) url.searchParams.set("name", this.name);
      if (this.closed) return;
      socket = new WebSocket(url.toString());
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === "NOT_FOUND") return this.stop("ended");
      return this.again();
    }
    this.socket = socket;
    this.heardAt = Date.now();
    socket.onmessage = (event: MessageEvent) => {
      if (this.socket !== socket) return;
      this.heardAt = Date.now();
      if (typeof event.data === "string" && event.data !== TOGETHER_PONG) this.heard(JSON.parse(event.data) as TogetherServerMessage);
    };
    socket.onclose = (event: CloseEvent) => {
      if (this.socket !== socket) return;
      this.drop();
      if (event.code === TOGETHER_CLOSE.ended) this.stop("ended");
      else if (event.code === TOGETHER_CLOSE.full) this.stop("full");
      else this.again();
    };
    this.pingTimer = setInterval(() => {
      if (Date.now() - this.heardAt > SILENT_MS) {
        this.drop();
        this.again();
      } else if (socket.readyState === 1) socket.send(TOGETHER_PING);
    }, PING_MS);
  }

  private heard(message: TogetherServerMessage): void {
    switch (message.t) {
      case "state":
        this.state = { seq: message.seq, values: message.values };
        this.retryMs = RETRY_MIN_MS;
        this.show({ connection: "open", you: message.you, people: message.people });
        this.tell();
        return;
      case "changes": {
        if (!this.state) return;
        const values = { ...this.state.values };
        for (const { key, value } of message.changes) {
          if (value === null) delete values[key];
          else values[key] = value;
        }
        this.state = { seq: message.seq, values };
        this.tell();
        return;
      }
      case "wrote":
      case "refused": {
        const waiting = this.writes.get(message.id);
        if (!waiting) return;
        this.writes.delete(message.id);
        clearTimeout(waiting.timer);
        if (message.t === "wrote") waiting.resolve({ seq: message.seq, ...(message.conflicts ? { conflicts: message.conflicts } : {}) });
        else waiting.reject(message.retry ? later(message.message) : Object.assign(new Error(message.message), { code: "BAD_REQUEST" }));
        return;
      }
      case "people":
        this.show({ people: message.people });
        return;
      case "reload":
        this.onReload();
    }
  }

  private tell(): void {
    for (const watcher of [...this.watchers]) watcher(this.stateFor());
  }

  private stop(connection: "ended" | "full"): void {
    this.closed = true;
    this.show({ connection, people: [] });
  }

  private again(): void {
    if (this.closed || this.retryTimer) return;
    this.show({ connection: "lost" });
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.connect();
    }, this.retryMs * (0.75 + Math.random() / 2));
    this.retryMs = Math.min(RETRY_MAX_MS, this.retryMs * 2);
  }

  private drop(): void {
    const socket = this.socket;
    this.socket = null;
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
    if (socket) {
      socket.onmessage = null;
      socket.onclose = null;
      try {
        socket.close();
      } catch {
        // Already closed.
      }
    }
    for (const waiting of this.writes.values()) {
      clearTimeout(waiting.timer);
      waiting.reject(later("The connection was lost."));
    }
    this.writes.clear();
  }
}