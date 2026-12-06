import { Buffer } from "./buffer";
import { N, sinkRouter } from "./natives";
import { Duplex } from "./stream";
import { EventEmitter } from "./events";

const routes = sinkRouter();
let sinkSet = false;
const ensureSink = () => { if (!sinkSet) { N.net.setSink(routes.sink); sinkSet = true; } };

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
    if (typeof options?.fd === "number") this.attach(N.net.adopt(options.fd));
  }
  /** @internal */ attach(handle: number) {
    ensureSink();
    this.handle = handle;
    routes.on(handle, (kind, a, b) => {
      if (kind === "data") { if (!this.push(Buffer.from(a as ArrayBuffer))) N.net.pause(handle); }
      else if (kind === "end") { this.push(null); if (!this.allowHalfOpen) this.once("end", () => queueMicrotask(() => { if (!this.writableEnded) this.end(); })); }
      else if (kind === "close") { routes.off(handle); this.emit("close", !!a); }
      else if (kind === "error") { this.emit("error", Object.assign(new Error(String(b ?? a)), { code: a })); }
    });
    return this;
  }
  connect(target: { path?: string; host?: string; port?: number } | string | number, hostOrCb?: string | (() => void), cb?: () => void) {
    const t = typeof target === "string" ? { path: target } : typeof target === "number" ? { port: target, host: typeof hostOrCb === "string" ? hostOrCb : "127.0.0.1" } : target;
    const done = typeof hostOrCb === "function" ? hostOrCb : cb;
    this.connecting = true;
    N.net.connect(t).then((h) => { this.connecting = false; this.attach(h); this.emit("connect"); this.emit("ready"); done?.(); }, (e) => { this.connecting = false; this.emit("error", e); this.emit("close", true); });
    return this;
  }
  override _write(chunk: unknown, enc: string, cb: (e?: Error | null) => void) {
    if (!this.handle) { this.once("connect", () => this._write(chunk, enc, cb)); return; }
    const data = typeof chunk === "string" ? chunk : (chunk as Uint8Array);
    this.bytesWritten += typeof data === "string" ? data.length : data.length;
    N.net.write(this.handle, data).then(() => cb(), cb);
  }
  override _final(cb: (e?: Error | null) => void) { if (!this.handle && this.connecting) { this.once("connect", () => this._final(cb)); return; } if (this.handle) N.net.end(this.handle); cb(); }
  override destroy(error?: Error | null) { if (this.handle) N.net.destroy(this.handle); return super.destroy(error); }
  setNoDelay(on = true) { if (this.handle) N.net.setNoDelay(this.handle, on); return this; }
  setKeepAlive() { return this; }
  setTimeout(_ms: number, _cb?: () => void) { return this; }
  ref() { return this; }
  unref() { return this; }
  address() { return { address: this.remoteAddress ?? "", port: this.remotePort ?? 0 }; }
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