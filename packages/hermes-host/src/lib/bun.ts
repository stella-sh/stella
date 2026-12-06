import { Buffer } from "./buffer";
import { N, sinkRouter, utf8, view } from "./natives";
import { EventEmitter } from "./events";
import { spawn as cpSpawn, spawnSync as cpSpawnSync } from "./child_process";
import { createHash, createHmac } from "./crypto";
import { Socket, isIP } from "./net";
import { Readable } from "./stream";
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
  terminate() { if (this.readyState >= 3) return; this.readyState = 2; N.ws.terminate(this._id); }
  getBufferedAmount() { return N.ws.bufferedAmount(this._id); }
}

/** Routes a server's events until its "closed", which settles `onClosed`. */
function routeServer(handle: number, onRequest: (ev: HttpRequestEvent) => void, onClosed: () => void) {
  httpRoutes.on(handle, (kind, a) => {
    if (kind === "request") onRequest(a as HttpRequestEvent);
    else if (kind === "closed") { httpRoutes.off(handle); onClosed(); }
  });
}
type HttpRequestEvent = { id: number; method: string; url: string; headers: string[]; body: ArrayBuffer | null; upgrade: boolean; remoteAddress?: string };

export function serve(options: ServeOptions) {
  if (!httpSink) { N.http.setSink(httpRoutes.sink); httpSink = true; }
  const started = N.http.serve({ host: options.hostname ?? "127.0.0.1", port: options.port ?? 0, path: options.unix, idleTimeoutS: options.idleTimeout, maxBodyBytes: options.maxRequestBodySize });
  const upgradable = new WeakMap<Request, number>();
  const handlers = options.websocket;
  const server = {
    port: started.port, hostname: options.hostname ?? "127.0.0.1", url: new URL(`http://${options.hostname ?? "127.0.0.1"}:${started.port}/`),
    stop(closeActiveConnections = false) { N.http.close(started.handle, closeActiveConnections); return closed; },
    ref() {}, unref() {},
    upgrade(req: Request, o: UpgradeOptions = {}): boolean {
      const id = upgradable.get(req);
      if (id === undefined || !handlers) return false;
      upgradable.delete(req);
      const protocol = o.headers ? new Headers(o.headers).get("sec-websocket-protocol") : null;
      const handle = routeServerSocket(() => N.http.upgrade(id, protocol, handlers.maxPayloadLength), (kind, a, b) => {
        if (kind === "message") handlers.message?.(ws, typeof a === "string" ? a : Buffer.from(a as ArrayBuffer));
        else if (kind === "close") { ws.readyState = 3; handlers.close?.(ws, a ?? 1006, b ?? ""); }
      });
      const ws = new ServerWebSocket(handle, o.data, "127.0.0.1");
      if (handlers.open) queueMicrotask(() => handlers.open!(ws));
      return true;
    },
  };
  let settleClosed!: () => void;
  const closed = new Promise<void>((resolve) => (settleClosed = resolve));
  routeServer(started.handle, async (ev) => {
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
  }, () => settleClosed());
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
/** The connection of an "upgrade" request: handed to a WebSocketServer's handleUpgrade, or destroyed to refuse it. */
class UpgradeSocket extends EventEmitter {
  destroyed = false;
  /** @internal */ claimed = false;
  constructor(/** @internal */ readonly requestId: number, readonly remoteAddress: string | undefined) { super(); }
  destroy() {
    if (this.destroyed) return this;
    this.destroyed = true;
    if (!this.claimed) N.http.destroy(this.requestId);
    queueMicrotask(() => this.emit("close", false));
    return this;
  }
  end() { return this.destroy(); }
  write() { return false; }
  setTimeout() { return this; }
  setNoDelay() { return this; }
  setKeepAlive() { return this; }
}
export class HttpServer extends EventEmitter {
  private handle = 0;
  private closed: Promise<void> | null = null;
  constructor(listener?: (req: IncomingMessage, res: ServerResponse) => void) { super(); if (listener) this.on("request", listener); }
  listen(port?: number, host?: string | (() => void), cb?: () => void) {
    if (!httpSink) { N.http.setSink(httpRoutes.sink); httpSink = true; }
    const done = typeof host === "function" ? host : cb;
    const r = N.http.serve({ host: typeof host === "string" ? host : "127.0.0.1", port: port ?? 0 });
    this.handle = r.handle;
    (this as unknown as { _port: number })._port = r.port;
    let settle!: () => void;
    this.closed = new Promise<void>((resolve) => (settle = resolve));
    routeServer(r.handle, (ev) => {
      const headers: Record<string, string> = {};
      for (let i = 0; i < ev.headers.length; i += 2) headers[ev.headers[i]!] = ev.headers[i + 1]!;
      const req = new IncomingMessage(ev.method, ev.url, headers, ev.body);
      if (!ev.upgrade) { this.emit("request", req, new ServerResponse(ev.id)); return; }
      const socket = new UpgradeSocket(ev.id, ev.remoteAddress);
      if (!this.emit("upgrade", req, socket, Buffer.alloc(0))) socket.destroy();
    }, () => { settle(); this.emit("close"); });
    queueMicrotask(() => { this.emit("listening"); done?.(); });
    return this;
  }
  address() { return { port: (this as unknown as { _port: number })._port, address: "127.0.0.1", family: "IPv4" }; }
  /** Stops accepting; `cb` runs once the open connections have ended (idle ones close now), as in Node. */
  close(cb?: (error?: Error) => void) {
    if (!this.closed) { queueMicrotask(() => cb?.(Object.assign(new Error("Server is not running."), { code: "ERR_SERVER_NOT_RUNNING" }))); return this; }
    N.http.close(this.handle, false);
    if (cb) void this.closed.then(() => cb());
    return this;
  }
  closeAllConnections() { if (this.handle) N.http.close(this.handle, true); }
  closeIdleConnections() {}
}

const wsStates = { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 } as const;
/** The `ws` package's server-side WebSocket over a native ws handle. */
class NodeWebSocket extends EventEmitter {
  static readonly CONNECTING = 0; static readonly OPEN = 1; static readonly CLOSING = 2; static readonly CLOSED = 3;
  readonly CONNECTING = 0; readonly OPEN = 1; readonly CLOSING = 2; readonly CLOSED = 3;
  readyState: number = wsStates.OPEN;
  binaryType = "nodebuffer";
  /** @internal */ readonly _id: number;
  constructor(open: () => number, readonly protocol: string) {
    super();
    this._id = routeServerSocket(open, (kind, a, b) => {
      if (kind === "message") this.emit("message", typeof a === "string" ? Buffer.from(a) : Buffer.from(a as ArrayBuffer), typeof a !== "string");
      else if (kind === "error") this.emit("error", new Error(String(a ?? "WebSocket error")));
      else if (kind === "close") { this.readyState = wsStates.CLOSED; this.emit("close", a ?? 1006, Buffer.from(String(b ?? ""))); }
    });
  }
  get bufferedAmount() { return this.readyState === wsStates.OPEN ? N.ws.bufferedAmount(this._id) : 0; }
  send(data: string | ArrayBufferView | ArrayBuffer, options?: { binary?: boolean } | ((e?: Error) => void), cb?: (e?: Error) => void) {
    const done = typeof options === "function" ? options : cb;
    if (this.readyState !== wsStates.OPEN) { const e = new Error(`WebSocket is not open: readyState ${this.readyState}`); if (done) queueMicrotask(() => done(e)); else throw e; return; }
    const binary = typeof options === "object" && options?.binary !== undefined ? options.binary : typeof data !== "string";
    const bytes = typeof data === "string" ? data : data instanceof ArrayBuffer ? new Uint8Array(data) : view(data);
    N.ws.send(this._id, binary ? (typeof bytes === "string" ? utf8(bytes) : bytes) : typeof bytes === "string" ? bytes : new TextDecoder().decode(bytes));
    if (done) queueMicrotask(() => done());
  }
  close(code = 1000, reason: string | Uint8Array = "") {
    if (this.readyState >= wsStates.CLOSING) return;
    this.readyState = wsStates.CLOSING;
    N.ws.close(this._id, code, typeof reason === "string" ? reason : new TextDecoder().decode(reason));
  }
  terminate() { if (this.readyState === wsStates.CLOSED) return; this.readyState = wsStates.CLOSING; N.ws.terminate(this._id); }
  ping() {}
  pong() {}
}
/** The `ws` package's WebSocketServer in `noServer` mode: `handleUpgrade` completes an "upgrade" from node:http natively. */
export class WebSocketServer extends EventEmitter {
  readonly clients = new Set<NodeWebSocket>();
  constructor(private readonly options: { noServer?: boolean; maxPayload?: number; handleProtocols?: (protocols: Set<string>, req: IncomingMessage) => string | false; clientTracking?: boolean } = {}) {
    super();
    if (!options.noServer) throw new Error("WebSocketServer in the Hermes host supports only { noServer: true } with handleUpgrade");
  }
  handleUpgrade(req: IncomingMessage, socket: UpgradeSocket, _head: unknown, cb: (ws: NodeWebSocket, req: IncomingMessage) => void) {
    if (!(socket instanceof UpgradeSocket) || socket.destroyed || socket.claimed) throw new Error("handleUpgrade needs the socket of a pending node:http upgrade");
    const offered = new Set(String(req.headers["sec-websocket-protocol"] ?? "").split(",").map((p) => p.trim()).filter(Boolean));
    const chosen = offered.size ? (this.options.handleProtocols ? this.options.handleProtocols(offered, req) : offered.values().next().value) : false;
    socket.claimed = true;
    const ws = new NodeWebSocket(() => N.http.upgrade(socket.requestId, chosen || null, this.options.maxPayload), chosen || "");
    if (this.options.clientTracking !== false) { this.clients.add(ws); ws.once("close", () => this.clients.delete(ws)); }
    cb(ws, req);
  }
  close(cb?: () => void) { queueMicrotask(() => { this.emit("close"); cb?.(); }); }
}
type LookupAddress = { address: string; family: number };
type ClientOptions = {
  protocol?: string; hostname?: string; host?: string; port?: number | string; path?: string; method?: string;
  headers?: Record<string, string | number | string[]>; signal?: AbortSignal; timeout?: number;
  lookup?: (hostname: string, options: { all: true }, cb: (error: Error | null, addresses: LookupAddress[] | string, family?: number) => void) => void;
};
type ResponseListener = (res: ClientResponse) => void;

/** node:http's IncomingMessage on the client side, over the fetch body and read only as it is consumed. */
type ClientResponse = Readable & { statusCode: number; statusMessage: string; headers: Record<string, string | string[]>; rawHeaders: string[]; httpVersion: string; complete: boolean };

/** node:http's ClientRequest over the host fetch: the body goes out on end(), redirects come back as responses, nothing is
 * decompressed, and a `lookup` option resolves the host here so the connection goes only to the addresses it returned. */
class ClientRequest extends EventEmitter {
  private readonly chunks: Buffer[] = [];
  private readonly headers: Record<string, string> = {};
  private readonly controller = new AbortController();
  private response: ClientResponse | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  destroyed = false;
  writableEnded = false;
  readonly method: string;
  readonly path: string;
  constructor(private readonly url: URL, private readonly options: ClientOptions, cb?: ResponseListener) {
    super();
    this.method = (options.method ?? "GET").toUpperCase();
    this.path = url.pathname + url.search;
    for (const [k, v] of Object.entries(options.headers ?? {})) this.headers[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : String(v);
    if (cb) this.once("response", cb);
    if (options.timeout) this.setTimeout(options.timeout);
    const signal = options.signal;
    if (signal?.aborted) queueMicrotask(() => this.abortWith(signal.reason));
    else signal?.addEventListener("abort", () => this.abortWith(signal.reason), { once: true });
  }
  setHeader(name: string, value: string | number | string[]) { this.headers[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value); return this; }
  getHeader(name: string) { return this.headers[name.toLowerCase()]; }
  removeHeader(name: string) { delete this.headers[name.toLowerCase()]; }
  setTimeout(ms: number, cb?: () => void) {
    if (cb) this.once("timeout", cb);
    if (this.timer) clearTimeout(this.timer);
    this.timer = ms > 0 ? setTimeout(() => this.emit("timeout"), ms) : null;
    return this;
  }
  setNoDelay() { return this; }
  setSocketKeepAlive() { return this; }
  write(chunk: string | Uint8Array, encOrCb?: BufferEncoding | ((e?: Error | null) => void), cb?: (e?: Error | null) => void) {
    const done = typeof encOrCb === "function" ? encOrCb : cb;
    this.chunks.push(typeof chunk === "string" ? Buffer.from(chunk, typeof encOrCb === "string" ? encOrCb : "utf8") : Buffer.from(chunk));
    if (done) queueMicrotask(() => done(null));
    return true;
  }
  end(chunk?: string | Uint8Array | (() => void), encOrCb?: BufferEncoding | (() => void), cb?: () => void) {
    if (this.writableEnded) return this;
    const done = typeof chunk === "function" ? chunk : typeof encOrCb === "function" ? encOrCb : cb;
    if (chunk != null && typeof chunk !== "function") this.write(chunk, typeof encOrCb === "string" ? encOrCb : undefined);
    this.writableEnded = true;
    if (done) this.once("finish", done);
    queueMicrotask(() => { this.emit("finish"); void this.send(); });
    return this;
  }
  abort() { this.destroy(); }
  destroy(error?: Error) {
    if (this.destroyed) return this;
    this.destroyed = true;
    if (this.timer) clearTimeout(this.timer);
    this.controller.abort(error);
    if (this.response && !this.response.complete) this.response.destroy(error);
    queueMicrotask(() => { if (error) this.emit("error", error); this.emit("close"); });
    return this;
  }
  private abortWith(reason: unknown) {
    this.destroy(reason instanceof Error ? reason : Object.assign(new Error("The operation was aborted"), { name: "AbortError", code: "ABORT_ERR" }));
  }
  private resolvePin(): Promise<string[] | undefined> {
    const lookup = this.options.lookup;
    const host = this.url.hostname.replace(/^\[|\]$/g, "");
    if (!lookup || isIP(host)) return Promise.resolve(undefined);
    return new Promise((resolve, reject) => {
      lookup(host, { all: true }, (error, addresses) => {
        if (error) return reject(error);
        const list = Array.isArray(addresses) ? addresses.map((a) => a.address) : addresses ? [addresses] : [];
        if (list.length === 0) return reject(Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND", hostname: host }));
        resolve(list);
      });
    });
  }
  private fail(error: unknown) {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.timer) clearTimeout(this.timer);
    this.emit("error", error);
    this.emit("close");
  }
  private async send() {
    if (this.destroyed) return;
    let response: Response;
    try {
      const pin = await this.resolvePin();
      if (this.destroyed) return;
      const headers = { ...this.headers };
      const body = this.chunks.length && this.method !== "GET" && this.method !== "HEAD" ? Buffer.concat(this.chunks) : undefined;
      if (body) { delete headers["content-length"]; delete headers["transfer-encoding"]; }
      const init = { method: this.method, headers, body, redirect: "manual", signal: this.controller.signal, decompress: false, pin };
      response = await fetch(this.url, init as RequestInit);
    } catch (error) {
      this.fail(error);
      return;
    }
    if (this.timer) clearTimeout(this.timer);
    if (this.destroyed) { void response.body?.cancel(); return; }
    const res = (response.body ? Readable.fromWeb(response.body as unknown as ReadableStream<unknown>) : new Readable({ read() { this.push(null); } })) as ClientResponse;
    const headers: Record<string, string | string[]> = {};
    const rawHeaders: string[] = [];
    response.headers.forEach((value, name) => { if (name !== "set-cookie") { headers[name] = value; rawHeaders.push(name, value); } });
    const cookies = (response.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie?.() ?? [];
    if (cookies.length) { headers["set-cookie"] = cookies; for (const c of cookies) rawHeaders.push("set-cookie", c); }
    Object.assign(res, { statusCode: response.status, statusMessage: response.statusText, headers, rawHeaders, httpVersion: "1.1", complete: false });
    res.once("end", () => { res.complete = true; this.emit("close"); });
    this.response = res;
    if (!this.emit("response", res)) res.resume();
  }
}

const clientArgs = (defaultProtocol: string, a: string | URL | ClientOptions, b?: ClientOptions | ResponseListener, c?: ResponseListener): [URL, ClientOptions, ResponseListener | undefined] => {
  const cb = typeof b === "function" ? b : c;
  const extra = typeof b === "object" && b ? b : {};
  if (typeof a === "string" || a instanceof URL) {
    const url = new URL(String(a));
    if (extra.path) { const p = new URL(extra.path, url); url.pathname = p.pathname; url.search = p.search; }
    return [url, extra, cb];
  }
  const o = { ...a, ...extra };
  const host = o.hostname ?? (o.host ?? "localhost").replace(/:\d+$/, "");
  const bracketed = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return [new URL(`${o.protocol ?? defaultProtocol}//${bracketed}${o.port ? `:${o.port}` : ""}${o.path ?? "/"}`), o, cb];
};

const httpClient = (defaultProtocol: string) => {
  const request = (a: string | URL | ClientOptions, b?: ClientOptions | ResponseListener, c?: ResponseListener) => new ClientRequest(...clientArgs(defaultProtocol, a, b, c));
  const get = (a: string | URL | ClientOptions, b?: ClientOptions | ResponseListener, c?: ResponseListener) => request(a, b, c).end();
  return { request, get };
};

export const http = {
  createServer: (optsOrListener?: unknown, listener?: (req: IncomingMessage, res: ServerResponse) => void) => new HttpServer(typeof optsOrListener === "function" ? (optsOrListener as (req: IncomingMessage, res: ServerResponse) => void) : listener),
  ...httpClient("http:"),
  ClientRequest,
  Agent: class {}, globalAgent: {}, STATUS_CODES: {} as Record<number, string>, METHODS: ["GET", "HEAD", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"],
};

export const https = { ...http, ...httpClient("https:") };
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
const wyhash = (data: string | ArrayBufferView | ArrayBuffer, seed: number | bigint = 0): bigint => BigInt.asUintN(64, N.crypto.wyhash(typeof data === "string" ? data : view(data as ArrayBufferView), typeof seed === "bigint" ? BigInt.asIntN(64, seed) : seed));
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