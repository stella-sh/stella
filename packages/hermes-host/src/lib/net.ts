import { Buffer } from "./buffer";
import { N, sinkRouter } from "./natives";
import { Duplex } from "./stream";
import { EventEmitter } from "./events";

const routes = sinkRouter();
let sinkSet = false;
const ensureSink = () => { if (!sinkSet) { N.net.setSink(routes.sink); sinkSet = true; } };
/** Routes net events before a native call that creates sockets outside this module (a child's extra pipes). */
export const ensureNetSink = ensureSink;

export class Socket extends Duplex {
  /** @internal */ handle = 0;
  connecting = false;
  remoteAddress: string | undefined;
  remotePort: number | undefined;
  bytesWritten = 0;
  allowHalfOpen = false;
  constructor(options?: { fd?: number; allowHalfOpen?: boolean }) {
    super({ read: () => { if (this.handle) N.net.resume(this.handle); } });
    if (options?.allowHalfOpen) this.allowHalfOpen = true;
    if (typeof options?.fd === "number") { ensureSink(); this.attach(N.net.adopt(options.fd)); }
  }
  private idleMs = 0;
  private handleClosed = false;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  /** @internal */ attach(handle: number) {
    ensureSink();
    this.handle = handle;
    routes.on(handle, (kind, a, b, c) => {
      if (kind === "data") { this.touch(); if (!this.push(Buffer.from(a as ArrayBuffer))) N.net.pause(handle); }
      else if (kind === "connect") {
        this.connecting = false;
        if (typeof a === "string") { this.remoteAddress = a; this.remotePort = b as number; }
        this.touch();
        this.emit("connect");
        this.emit("ready");
      }
      else if (kind === "end") { this.push(null); if (!this.allowHalfOpen) this.once("end", () => queueMicrotask(() => { if (!this.writableEnded) this.end(); })); }
      else if (kind === "close") { routes.off(handle); this.connecting = false; this.clearIdle(); this.handleClosed = true; if (!this.destroyed) super.destroy(); }
      else if (kind === "error") { this.emit("error", Object.assign(new Error(String(b ?? a)), { code: a, ...(typeof c === "number" ? { errno: c } : {}), ...(this.connecting ? { syscall: "connect" } : {}) })); }
    });
    return this;
  }
  connect(target: { path?: string; host?: string; port?: number } | string | number, hostOrCb?: string | (() => void), cb?: () => void) {
    const t = typeof target === "string" ? { path: target } : typeof target === "number" ? { port: target, host: typeof hostOrCb === "string" ? hostOrCb : "127.0.0.1" } : target;
    const done = typeof hostOrCb === "function" ? hostOrCb : cb;
    if (done) this.once("connect", done);
    this.connecting = true;
    ensureSink();
    try { this.attach(N.net.connect(t)); }
    catch (error) { this.connecting = false; queueMicrotask(() => { this.emit("error", error); this.emit("close", true); }); }
    return this;
  }
  private touch() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = this.idleMs > 0 && !this.destroyed ? setTimeout(() => { this.idleTimer = null; this.emit("timeout"); }, this.idleMs) : null;
  }
  private clearIdle() { if (this.idleTimer) clearTimeout(this.idleTimer); this.idleTimer = null; }
  override _write(chunk: unknown, enc: string, cb: (e?: Error | null) => void) {
    if (!this.handle) { this.once("connect", () => this._write(chunk, enc, cb)); return; }
    this.touch();
    const data = typeof chunk === "string" ? chunk : (chunk as Uint8Array);
    this.bytesWritten += typeof data === "string" ? data.length : data.length;
    N.net.write(this.handle, data).then(() => cb(), (error) => cb(this.destroyed ? null : error));
  }
  override _final(cb: (e?: Error | null) => void) { if (!this.handle && this.connecting) { this.once("connect", () => this._final(cb)); return; } if (this.handle) N.net.end(this.handle); cb(); }
  override destroy(error?: Error | null) {
    this.clearIdle();
    if (this.handle && !this.handleClosed) { routes.off(this.handle); N.net.destroy(this.handle); }
    this.connecting = false;
    return super.destroy(error);
  }
  setNoDelay(on = true) { if (this.handle) N.net.setNoDelay(this.handle, on); return this; }
  setKeepAlive() { return this; }
  /** Emits "timeout" after `ms` without reads or writes (0 turns it off); the socket stays open, as in Node. */
  setTimeout(ms: number, cb?: () => void) {
    this.idleMs = ms;
    if (cb) { if (ms === 0) this.off("timeout", cb); else this.once("timeout", cb); }
    this.touch();
    return this;
  }
  ref() { return this; }
  unref() { return this; }
  address() { return { address: this.remoteAddress ?? "", port: this.remotePort ?? 0 }; }
  /** Stella: the engine keeps this connection across VM generations under `name` (see `Socket.kept`); false when it can't. */
  keep(name: string): boolean { return this.handle !== 0 && N.net.keep?.(this.handle, name) === true; }
  /** Stella: the connection an earlier generation kept under `name`, with what arrived for it since; null when there is none. */
  static kept(name: string): Socket | null {
    ensureSink();
    const handle = N.net.kept?.(name) ?? 0;
    return handle ? new Socket().attach(handle) : null;
  }
}

export class Server extends EventEmitter {
  /** @internal */ handle = 0;
  listening = false;
  private bound = { port: 0, address: "" };
  private pathBound = false;
  constructor(private readonly onConnection?: (socket: Socket) => void) { super(); if (onConnection) this.on("connection", onConnection); }
  listen(...args: unknown[]) {
    ensureSink();
    const cb = typeof args[args.length - 1] === "function" ? (args.pop() as () => void) : undefined;
    const first = args[0];
    const target = typeof first === "object" && first ? (first as { path?: string; port?: number; host?: string; backlog?: number; exclusive?: boolean }) : typeof first === "string" ? { path: first } : { port: Number(first ?? 0), host: typeof args[1] === "string" ? args[1] : "127.0.0.1" };
    try {
      const r = N.net.listen(target);
      this.handle = r.handle;
      this.bound = { port: r.port, address: r.address };
      this.pathBound = typeof target.path === "string";
      this.listening = true;
      routes.on(r.handle, (kind, a, b, c) => {
        if (kind === "connection") { const s = new Socket().attach(a as number); s.remoteAddress = b as string; s.remotePort = c as number; this.emit("connection", s); }
        else if (kind === "error") this.emit("error", Object.assign(new Error(String(a)), { code: a }));
      });
      queueMicrotask(() => { this.emit("listening"); cb?.(); });
    } catch (error) { queueMicrotask(() => this.emit("error", error)); }
    return this;
  }
  address() { return this.pathBound ? this.bound.address : { port: this.bound.port, address: this.bound.address, family: "IPv4" }; }
  close(cb?: (e?: Error) => void) { if (this.handle) { N.net.closeServer(this.handle); routes.off(this.handle); } this.listening = false; queueMicrotask(() => { this.emit("close"); cb?.(); }); return this; }
  ref() { return this; }
  unref() { return this; }
}
export const createServer = (optsOrListener?: unknown, listener?: (s: Socket) => void) => new Server(typeof optsOrListener === "function" ? (optsOrListener as (s: Socket) => void) : listener);
export const createConnection = (...args: Parameters<Socket["connect"]>) => new Socket().connect(...args);
export const connect = createConnection;
export const isIPv4 = (s: string) => /^(\d{1,3})(\.\d{1,3}){3}$/.test(s) && s.split(".").every((p) => Number(p) <= 255);
export const isIPv6 = (s: string) => s.includes(":") && /^[0-9a-fA-F:.]+$/.test(s);
export const isIP = (s: string) => (isIPv4(s) ? 4 : isIPv6(s) ? 6 : 0);
export default { Socket, Server, createServer, createConnection, connect, isIP, isIPv4, isIPv6 };