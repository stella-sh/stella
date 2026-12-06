import { Buffer } from "./buffer";
import { N, sinkRouter, utf8, view } from "./natives";
import { EventEmitter } from "./events";
import { spawn as cpSpawn, spawnSync as cpSpawnSync } from "./child_process";
import { createHash, createHmac } from "./crypto";
import { Socket } from "./net";
import { FileBlob, routeServerSocket } from "./web";
import { fileURLToPath } from "./url";

const httpRoutes = sinkRouter();
let httpSink = false;
type ServerSocketHandlers = {
  open?(ws: ServerWebSocket): void;
  message?(ws: ServerWebSocket, message: string | Buffer): void;
  close?(ws: ServerWebSocket, code: number, reason: string): void;
  maxPayloadLength?: number;
};
type ServeOptions = { port?: number; hostname?: string; unix?: string; idleTimeout?: number; maxRequestBodySize?: number; fetch(req: Request, server: unknown): Response | undefined | Promise<Response | undefined>; websocket?: ServerSocketHandlers };
type UpgradeOptions = { data?: unknown; headers?: HeadersInit };

class ServerWebSocket {
  readyState = 1;
  constructor(readonly _id: number, public data: unknown, readonly remoteAddress: string) {}
  send(message: string | ArrayBufferView | ArrayBuffer): number {
    if (this.readyState !== 1) return 0;
    const bytes = typeof message === "string" ? message : message instanceof ArrayBuffer ? new Uint8Array(message) : view(message);
    N.ws.send(this._id, bytes);
    return typeof bytes === "string" ? bytes.length : bytes.byteLength;
  }
  sendText(message: string) { return this.send(message); }
  sendBinary(message: ArrayBufferView | ArrayBuffer) { return this.send(message); }
  close(code = 1000, reason = "") {
    if (this.readyState >= 2) return;
    this.readyState = 2;
    N.ws.close(this._id, code, reason);
  }
  terminate() { this.close(1006, ""); }
  getBufferedAmount() { return N.ws.bufferedAmount(this._id); }
}

export function serve(options: ServeOptions) {
  if (!httpSink) { N.http.setSink(httpRoutes.sink); httpSink = true; }
  const started = N.http.serve({ host: options.hostname ?? "127.0.0.1", port: options.port ?? 0, path: options.unix, idleTimeoutS: options.idleTimeout, maxBodyBytes: options.maxRequestBodySize });
  const upgradable = new WeakMap<Request, number>();
  const handlers = options.websocket;
  const server = {
    port: started.port, hostname: options.hostname ?? "127.0.0.1", url: new URL(`http://${options.hostname ?? "127.0.0.1"}:${started.port}/`),
    stop() { N.http.close(started.handle); httpRoutes.off(started.handle); },
    ref() {}, unref() {},
    upgrade(req: Request, o: UpgradeOptions = {}): boolean {
      const id = upgradable.get(req);
      if (id === undefined || !handlers) return false;
      upgradable.delete(req);
      const protocol = o.headers ? new Headers(o.headers).get("sec-websocket-protocol") : null;
      const handle = N.http.upgrade(id, protocol, handlers.maxPayloadLength);
      const ws = new ServerWebSocket(handle, o.data, "127.0.0.1");
      routeServerSocket(handle, (kind, a, b) => {
        if (kind === "message") handlers.message?.(ws, typeof a === "string" ? a : Buffer.from(a as ArrayBuffer));
        else if (kind === "close") { ws.readyState = 3; handlers.close?.(ws, a ?? 1006, b ?? ""); }
      });
      if (handlers.open) queueMicrotask(() => handlers.open!(ws));
      return true;
    },
  };
  httpRoutes.on(started.handle, async (kind, a) => {
    if (kind !== "request") return;
    const ev = a as { id: number; method: string; url: string; headers: string[]; body: ArrayBuffer | null; upgrade: boolean };
    const headers = new Headers();
    for (let i = 0; i < ev.headers.length; i += 2) headers.append(ev.headers[i]!, ev.headers[i + 1]!);
    const host = headers.get("host") ?? `127.0.0.1:${started.port}`;
    const req = new Request(ev.url.startsWith("http") ? ev.url : `http://${host}${ev.url}`, { method: ev.method, headers, body: ev.body && ev.method !== "GET" && ev.method !== "HEAD" ? ev.body : undefined });
    if (ev.upgrade) upgradable.set(req, ev.id);
    let res: Response | undefined;
    try { res = await options.fetch(req, server); } catch (error) { res = new Response(String(error), { status: 500 }); }
    if (ev.upgrade && !upgradable.has(req)) return;
    upgradable.delete(req);
    res ??= new Response("Upgrade failed", { status: 400 });
    const flat: string[] = [];
    res.headers.forEach((v, k) => flat.push(k, v));
    N.http.respond(ev.id, res.status, flat, new Uint8Array(await res.arrayBuffer()));
  });
  return server;
}

class IncomingMessage extends EventEmitter {
  constructor(readonly method: string, readonly url: string, readonly headers: Record<string, string>, private readonly body: ArrayBuffer | null) { super(); queueMicrotask(() => { if (body?.byteLength) this.emit("data", Buffer.from(body)); this.emit("end"); }); }
  async *[Symbol.asyncIterator]() { if (this.body?.byteLength) yield Buffer.from(this.body); }
}
class ServerResponse extends EventEmitter {
  statusCode = 200;
  private headers: Record<string, string> = {};
  private chunks: Uint8Array[] = [];
  headersSent = false;
  constructor(private readonly id: number) { super(); }
  setHeader(k: string, v: string | number | string[]) { this.headers[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : String(v); return this; }
  getHeader(k: string) { return this.headers[k.toLowerCase()]; }
  removeHeader(k: string) { delete this.headers[k.toLowerCase()]; }
  writeHead(status: number, headers?: Record<string, string>) { this.statusCode = status; for (const [k, v] of Object.entries(headers ?? {})) this.setHeader(k, v); return this; }
  write(chunk: string | Uint8Array) { this.chunks.push(typeof chunk === "string" ? utf8(chunk) : chunk); return true; }
  end(chunk?: string | Uint8Array) {
    if (chunk !== undefined) this.write(chunk);
    this.headersSent = true;
    N.http.respond(this.id, this.statusCode, Object.entries(this.headers).flat(), Buffer.concat(this.chunks));
    this.emit("finish");
  }
}
export class HttpServer extends EventEmitter {
  private handle = 0;
  constructor(listener?: (req: IncomingMessage, res: ServerResponse) => void) { super(); if (listener) this.on("request", listener); }
  listen(port?: number, host?: string | (() => void), cb?: () => void) {
    if (!httpSink) { N.http.setSink(httpRoutes.sink); httpSink = true; }
    const done = typeof host === "function" ? host : cb;
    const r = N.http.serve({ host: typeof host === "string" ? host : "127.0.0.1", port: port ?? 0 });
    this.handle = r.handle;
    (this as unknown as { _port: number })._port = r.port;
    httpRoutes.on(r.handle, (kind, a) => {
      if (kind !== "request") return;
      const ev = a as { id: number; method: string; url: string; headers: string[]; body: ArrayBuffer | null; upgrade: boolean };
      const headers: Record<string, string> = {};
      for (let i = 0; i < ev.headers.length; i += 2) headers[ev.headers[i]!] = ev.headers[i + 1]!;
      const req = new IncomingMessage(ev.method, ev.url, headers, ev.body);
      if (ev.upgrade) this.emit("upgrade", Object.assign(req, { requestId: ev.id }), null, Buffer.alloc(0));
      else this.emit("request", req, new ServerResponse(ev.id));
    });
    queueMicrotask(() => { this.emit("listening"); done?.(); });
    return this;
  }
  address() { return { port: (this as unknown as { _port: number })._port, address: "127.0.0.1", family: "IPv4" }; }
  close(cb?: () => void) { N.http.close(this.handle); httpRoutes.off(this.handle); queueMicrotask(() => cb?.()); return this; }
}
export const http = {
  createServer: (optsOrListener?: unknown, listener?: (req: IncomingMessage, res: ServerResponse) => void) => new HttpServer(typeof optsOrListener === "function" ? (optsOrListener as (req: IncomingMessage, res: ServerResponse) => void) : listener),
  request: () => { throw new Error("node:http request is not available in the Hermes host: use fetch (with reach: \"public\" for public-only)"); },
  get: () => { throw new Error("node:http get is not available in the Hermes host: use fetch"); },
  Agent: class {}, globalAgent: {}, STATUS_CODES: {} as Record<number, string>, METHODS: ["GET", "HEAD", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"],
};

const S_IFMT = 0o170000, S_IFREG = 0o100000;
/** `Bun.file(fd)`: pipes, FIFOs and sockets stream as they become readable; regular files read to their end. */
class BunFdFile extends Blob {
  constructor(readonly fd: number, type?: string) { super([], { type: type ?? "application/octet-stream" }); }
  override get size() { return N.fs.fstat(this.fd)[7] ?? 0; }
  override stream() {
    const fd = this.fd;
    if (((N.fs.fstat(fd)[2] ?? 0) & S_IFMT) !== S_IFREG) {
      const socket = new Socket({ fd, allowHalfOpen: true });
      return new ReadableStream<Uint8Array<ArrayBuffer>>({
        start(c) { socket.on("data", (d: Uint8Array) => c.enqueue(new Uint8Array(d))); socket.on("end", () => c.close()); socket.on("error", (e: unknown) => c.error(e)); },
        cancel() { socket.destroy(); },
      });
    }
    return new ReadableStream<Uint8Array<ArrayBuffer>>({
      async pull(c) {
        const got = new Uint8Array((await N.fs.readAsync(fd, 65536, -1)) as ArrayBuffer);
        if (got.byteLength) c.enqueue(got); else c.close();
      },
    });
  }
  override async bytes() {
    const parts: Uint8Array[] = [];
    for await (const part of this.stream() as unknown as AsyncIterable<Uint8Array>) parts.push(part);
    return new Uint8Array(Buffer.concat(parts));
  }
  override async arrayBuffer() { return (await this.bytes()).buffer as ArrayBuffer; }
  override async text() { return new TextDecoder().decode(await this.bytes()); }
  async json() { return JSON.parse(await this.text()); }
}
const pathOf = (p: string | URL | FileBlob) => (p instanceof FileBlob ? p.name : p instanceof URL ? fileURLToPath(p) : p);
async function write(dest: string | URL | FileBlob, data: string | ArrayBufferView | ArrayBuffer | Blob | Response): Promise<number> {
  const path = pathOf(dest);
  const bytes = typeof data === "string" ? utf8(data) : data instanceof Blob || data instanceof Response ? new Uint8Array(await data.arrayBuffer()) : view(data as ArrayBufferView);
  await N.fs.writeFileAsync(path, bytes, 0o1101, 0o666);
  return bytes.length;
}
const wyhash = (data: string | ArrayBufferView | ArrayBuffer, seed: number | bigint = 0): bigint => BigInt.asUintN(64, N.crypto.wyhash(typeof data === "string" ? data : view(data as ArrayBufferView), seed));
const crc32 = (data: string | ArrayBufferView | ArrayBuffer, seed = 0): number => N.zlib.crc32(typeof data === "string" ? data : view(data as ArrayBufferView), seed) >>> 0;
class CryptoHasher {
  private readonly h: ReturnType<typeof createHash>;
  constructor(readonly algorithm: string, key?: string | ArrayBufferView) { this.h = key === undefined ? createHash(algorithm) : createHmac(algorithm, key as string); }
  update(data: string | ArrayBufferView | ArrayBuffer, enc?: string) { this.h.update(data as string, enc); return this; }
  digest(enc?: string) { return this.h.digest(enc); }
  copy() { return Object.assign(Object.create(CryptoHasher.prototype), { algorithm: this.algorithm, h: this.h.copy() }); }
}
const SIGNALS: Record<string, number> = { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGABRT: 6, SIGKILL: 9, SIGUSR1: 10, SIGSEGV: 11, SIGUSR2: 12, SIGPIPE: 13, SIGALRM: 14, SIGTERM: 15 };
type NodeOut = { on(n: string, f: (...a: any[]) => void): void; pause(): void; resume(): void; destroy(): void } | null;
/** A Node child stream as a Web stream that pulls: the child stops being read while the stream holds a full queue. */
const webStream = (r: NodeOut) => {
  if (!r) return undefined;
  return new ReadableStream<Uint8Array>({
    start(c) {
      r.on("data", (d: Uint8Array) => { c.enqueue(new Uint8Array(d)); if ((c.desiredSize ?? 1) <= 0) r.pause(); });
      r.on("end", () => c.close());
      r.on("error", (e: unknown) => c.error(e));
    },
    pull() { r.resume(); },
    cancel() { r.destroy(); },
  }, { highWaterMark: 64 << 10, size: (chunk?: Uint8Array) => chunk?.byteLength ?? 0 });
};
/** Bun.spawn: a Subprocess facade over a Node child, which keeps its own Node streams. */
function spawn(cmdOrOpts: string[] | { cmd: string[] }, maybe: Record<string, any> = {}) {
  const o: Record<string, any> = Array.isArray(cmdOrOpts) ? { ...maybe, cmd: cmdOrOpts } : { ...cmdOrOpts, ...maybe };
  const io = (s: unknown, d: string) => (s === undefined ? d : s === null ? "ignore" : s);
  const child = cpSpawn(o.cmd[0], o.cmd.slice(1), { cwd: o.cwd, env: o.env, stdio: [io(o.stdin ?? o.stdio?.[0], "ignore"), io(o.stdout ?? o.stdio?.[1], "pipe"), io(o.stderr ?? o.stdio?.[2], "inherit"), ...(o.ipc ? ["ipc"] : [])] as never, windowsHide: o.windowsHide });
  if (child.spawnError) throw child.spawnError;
  const stdin = child.stdin;
  const stdout = webStream(child.stdout), stderr = webStream(child.stderr);
  const sink = stdin && {
    write: (d: string | ArrayBufferView | ArrayBuffer) => { const bytes = typeof d === "string" ? utf8(d) : view(d); stdin.write(bytes); return bytes.byteLength; },
    end: () => { stdin.end(); return 0; },
    flush: () => 0,
    ref() {}, unref() {},
  };
  let settle!: (code: number) => void;
  const exited = new Promise<number>((resolve) => (settle = resolve));
  const subprocess = {
    pid: child.pid!, exited, stdin: sink ?? undefined, stdout, stderr, readable: stdout, stdio: [sink ?? null, stdout ?? null, stderr ?? null],
    get exitCode() { return child.exitCode; }, get signalCode() { return child.signalCode; }, get killed() { return child.killed; }, get connected() { return child.connected; },
    kill: (signal?: string | number) => void child.kill(signal),
    send: (message: unknown) => child.send(message), disconnect: () => child.disconnect(),
    ref() {}, unref() {}, resourceUsage: () => undefined,
  };
  if (o.ipc) child.on("message", (m: unknown) => o.ipc(m, subprocess));
  child.on("exit", (code: number | null, signal: string | null) => {
    const signo = signal ? SIGNALS[signal] ?? 0 : null;
    settle(code ?? (signo !== null ? 128 + signo : 1));
    try { o.onExit?.(subprocess, code, signo, undefined); } catch (error) { queueMicrotask(() => { throw error; }); }
  });
  return subprocess;
}function spawnSync(cmdOrOpts: string[] | { cmd: string[] }, maybe: Record<string, any> = {}) {
  const o: Record<string, any> = Array.isArray(cmdOrOpts) ? { ...maybe, cmd: cmdOrOpts } : { ...cmdOrOpts, ...maybe };
  const r = cpSpawnSync(o.cmd[0], o.cmd.slice(1), { cwd: o.cwd, env: o.env, input: o.stdin instanceof Uint8Array || typeof o.stdin === "string" ? o.stdin : undefined, stdio: ["pipe", o.stdout === "inherit" ? "inherit" : "pipe", o.stderr === "inherit" ? "inherit" : "pipe"] });
  return { exitCode: r.status ?? 1, success: r.status === 0, signalCode: r.signal, stdout: r.stdout, stderr: r.stderr, pid: r.pid };
}
const which = (bin: string, o?: { PATH?: string }) => {
  const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};
  const win = N.core.info.platform === "win32";
  for (const dir of (o?.PATH ?? env.PATH ?? "").split(win ? ";" : ":")) {
    if (!dir) continue;
    for (const ext of win ? ["", ".exe", ".cmd", ".bat"] : [""]) { const full = `${dir}${win ? "\\" : "/"}${bin}${ext}`; if (N.fs.access(full, win ? 0 : 1)) return full; }
  }
  return null;
};
export function createBun() {
  const env = (globalThis as { process?: { env: Record<string, string> } }).process!.env;
  return {
    version: "1.4.4", revision: "hermes", env, main: N.core.info.argv[1] ?? "", argv: N.core.info.argv,
    file: (p: string | URL | number, o?: { type?: string }) => (typeof p === "number" ? new BunFdFile(p, o?.type) : new FileBlob(pathOf(p), o?.type)), write, serve, spawn, spawnSync, which, CryptoHasher,
    hash: Object.assign((d: string | ArrayBufferView | ArrayBuffer, seed?: number | bigint) => wyhash(d, seed), { wyhash, crc32 }),
    gc: () => N.core.gc(), shrink: () => N.core.gc(), sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)), sleepSync: (ms: number) => N.core.sleepSync(ms),
    nanoseconds: () => Math.round(N.core.now() * 1e6), stdin: { stream: () => { throw new Error("Bun.stdin is not available in the Hermes host"); } },
    resolveSync: (spec: string, from: string) => { const resolve = N.transpile?.resolve; if (!resolve) throw new Error("Bun.resolveSync needs the engine's module pipeline (__stellaNative.transpile)"); return resolve(spec, from); },
    build: () => { throw new Error("Bun.build is not available in the Hermes host: the engine's oxc pipeline (T2c) builds modules"); },
    Transpiler: class { constructor() { throw new Error("Bun.Transpiler is not available in the Hermes host: use the engine's oxc pipeline (T2c)"); } },
    markdown: { render() { throw new Error("Bun.markdown is not available in the Hermes host: use __stellaNative.markdown.inlineText / plainText"); } },
    Image: class { constructor() { throw new Error("Bun.Image is not available in the Hermes host: use __stellaNative.image"); } },
    isMainThread: true, enableANSIColors: false, peek: <T>(p: T) => p, deepEquals: (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b),
    inspect: (v: unknown) => String(v), escapeHTML: (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`),
  };
}
void Buffer;