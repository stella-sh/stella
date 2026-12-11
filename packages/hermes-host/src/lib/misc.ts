import { Buffer } from "./buffer";
import { N, collector, sinkRouter, view } from "./natives";
import { EventEmitter } from "./events";
import { fileURLToPath } from "./url";
import { Readable, Transform } from "./stream";
import { StringDecoder } from "./string_decoder";
export { StringDecoder };
import type { SqlValue, ZlibKind } from "../native";

type ZlibOptions = { level?: number; maxOutputLength?: number; chunkSize?: number };
const level = (o?: ZlibOptions) => o?.level ?? -1;
const input = (data: string | ArrayBufferView) => (typeof data === "string" ? Buffer.from(data) : view(data));
const oneShot = (kind: ZlibKind) => (data: string | ArrayBufferView, o?: ZlibOptions) => Buffer.from(N.zlib.process(kind, input(data), level(o), o?.maxOutputLength));
const callback = (kind: ZlibKind) => (data: string | ArrayBufferView, oOrCb: unknown, cb?: (e: Error | null, r?: Buffer) => void) => {
  const done = (typeof oOrCb === "function" ? oOrCb : cb) as (e: Error | null, r?: Buffer) => void;
  const o = typeof oOrCb === "object" && oOrCb ? (oOrCb as ZlibOptions) : undefined;
  N.zlib.processAsync(kind, input(data), level(o), o?.maxOutputLength).then((r) => done(null, Buffer.from(r)), (e) => done(e));
};
const streaming = (kind: ZlibKind) => (o?: ZlibOptions) => {
  const h = N.zlib.create(kind, level(o));
  const chunk = Math.max(64, o?.chunkSize ?? 65536);
  let resume: (() => void) | null = null;
  const t = new Transform({
    transform(data, _e, cb) { drain(() => N.zlib.push(h, view(data as Uint8Array), false, chunk), cb); },
    flush(cb) { drain(() => N.zlib.push(h, new Uint8Array(0), true, chunk), cb); },
    destroy(error, cb) { N.zlib.free(h); cb(error); },
  });
  const drain = (next: () => ArrayBuffer, cb: (e?: Error | null) => void) => {
    try {
      for (let out = next(); out.byteLength; out = N.zlib.pull(h, chunk)) {
        if (t.destroyed) return;
        if (!t.push(Buffer.from(out))) {
          resume = () => { resume = null; drain(() => N.zlib.pull(h, chunk), cb); };
          return;
        }
      }
      cb();
    } catch (e) { cb(e as Error); }
  };
  t._read = () => resume?.();
  zlibStreams.track(t, h);
  return t;
};
export const zlib = {
  deflateSync: oneShot("deflate"), deflateRawSync: oneShot("deflateRaw"), gzipSync: oneShot("gzip"), inflateSync: oneShot("inflate"), inflateRawSync: oneShot("inflateRaw"), gunzipSync: oneShot("gunzip"),
  brotliCompressSync: oneShot("brotliCompress"), brotliDecompressSync: oneShot("brotliDecompress"),
  deflate: callback("deflate"), deflateRaw: callback("deflateRaw"), gzip: callback("gzip"), inflate: callback("inflate"), inflateRaw: callback("inflateRaw"), gunzip: callback("gunzip"), brotliDecompress: callback("brotliDecompress"),
  createDeflate: streaming("deflate"), createDeflateRaw: streaming("deflateRaw"), createGzip: streaming("gzip"), createInflate: streaming("inflate"), createInflateRaw: streaming("inflateRaw"), createGunzip: streaming("gunzip"), createBrotliDecompress: streaming("brotliDecompress"),
  crc32: (data: string | ArrayBufferView, initial = 0) => N.zlib.crc32(typeof data === "string" ? data : view(data), initial),
  constants: { Z_NO_FLUSH: 0, Z_SYNC_FLUSH: 2, Z_FINISH: 4, Z_BEST_SPEED: 1, Z_BEST_COMPRESSION: 9, Z_DEFAULT_COMPRESSION: -1, BROTLI_PARAM_QUALITY: 1 },
};

const statements = collector((h) => N.sqlite.finalize(h));
const databases = collector((h) => N.sqlite.close(h));
const zlibStreams = collector((h) => N.zlib.free(h));
type Params = SqlValue[] | Record<string, SqlValue> | null;
const params = (args: unknown[]): Params => (args.length === 0 ? null : args.length === 1 && args[0] !== null && typeof args[0] === "object" && !(args[0] instanceof Uint8Array) ? (args[0] as Params) : (args as SqlValue[]));
class Statement {
  private safe = false;
  constructor(readonly db: Database, readonly handle: number, readonly source: string) { statements.track(this, handle); }
  all(...args: unknown[]) { return N.sqlite.all(this.handle, params(args), false, this.safe) as Record<string, unknown>[]; }
  get(...args: unknown[]) { return (N.sqlite.get(this.handle, params(args), false, this.safe) ?? this.db.missingRow) as Record<string, unknown> | null; }
  values(...args: unknown[]) { return N.sqlite.all(this.handle, params(args), true, this.safe) as unknown[][]; }
  run(...args: unknown[]) { return N.sqlite.run(this.handle, params(args)); }
  iterate(...args: unknown[]) { return this.all(...args)[Symbol.iterator](); }
  *[Symbol.iterator]() { yield* this.all(); }
  get columnNames() { return N.sqlite.columns(this.handle); }
  columns() { return this.columnNames.map((name) => ({ name })); }
  setReadBigInts(on: boolean) { this.safe = on; return this; }
  safeIntegers(on = true) { this.safe = on; return this; }
  finalize() { statements.untrack(this); N.sqlite.finalize(this.handle); }
  toString() { return this.source; }
}
export class Database {
  readonly handle: number;
  readonly cache = new Map<string, Statement>();
  /** bun:sqlite answers a missing row with null, node:sqlite with undefined. */
  missingRow: null | undefined = null;
  constructor(readonly filename = ":memory:", options: { readonly?: boolean; create?: boolean; readOnly?: boolean; strict?: boolean } | number = {}) {
    const o = typeof options === "number" ? { readonly: options === 1 } : options;
    this.handle = N.sqlite.open(filename, !!(o.readonly ?? o.readOnly), o.create !== false);
    databases.track(this, this.handle);
  }
  prepare(sql: string) { return new Statement(this, N.sqlite.prepare(this.handle, sql), sql); }
  query(sql: string) { let s = this.cache.get(sql); if (!s) this.cache.set(sql, (s = this.prepare(sql))); return s; }
  exec(sql: string, ...args: unknown[]) { if (args.length) { const s = this.prepare(sql); try { s.run(...args); } finally { s.finalize(); } return; } N.sqlite.exec(this.handle, sql); }
  run(sql: string, ...args: unknown[]) { return args.length ? this.prepare(sql).run(...args) : (N.sqlite.exec(this.handle, sql), { changes: 0, lastInsertRowid: 0 }); }
  get inTransaction() { return N.sqlite.inTransaction(this.handle); }
  /** Moves this WAL database's checkpoints to the engine's checkpoint thread; the returned function hands them back to SQLite. */
  checkpointOffThread(): () => void { const h = N.sqlite.checkpointOffThread(this.handle); return () => N.sqlite.checkpointRelease(h); }
  transaction<A extends unknown[], R>(fn: (...args: A) => R) {
    const run = (mode: string) => (...args: A): R => {
      N.sqlite.exec(this.handle, `BEGIN ${mode}`);
      try { const r = fn(...args); N.sqlite.exec(this.handle, "COMMIT"); return r; } catch (e) { N.sqlite.exec(this.handle, "ROLLBACK"); throw e; }
    };
    return Object.assign(run("DEFERRED"), { deferred: run("DEFERRED"), immediate: run("IMMEDIATE"), exclusive: run("EXCLUSIVE") });
  }
  close() { for (const s of this.cache.values()) s.finalize(); this.cache.clear(); databases.untrack(this); N.sqlite.close(this.handle); }
  [Symbol.dispose]() { this.close(); }
}
export class DatabaseSync extends Database {
  constructor(path: string, options: { readOnly?: boolean; open?: boolean } = {}) { super(path, { readonly: options.readOnly }); this.missingRow = undefined; }
  isOpen = true;
  override close() { super.close(); this.isOpen = false; }
}

type Store = unknown;
type Frames = { storage: AsyncLocalStorage<Store>; value: Store }[];
const jsSlot = (): { get(): Frames; set(frames: Frames): void } => { let frames: Frames = []; return { get: () => frames, set: (next) => { frames = next; } }; };
const nativeSlot = N.core.asyncContext as { get(): Frames | undefined; set(frames: Frames): void } | undefined;
const slot = nativeSlot ? { get: (): Frames => nativeSlot.get() ?? [], set: (frames: Frames) => nativeSlot.set(frames) } : jsSlot();
export class AsyncLocalStorage<T> {
  getStore(): T | undefined { const frames = slot.get(); for (let i = frames.length - 1; i >= 0; i--) if (frames[i]!.storage === this) return frames[i]!.value as T; return undefined; }
  run<R>(store: T, fn: (...args: any[]) => R, ...args: unknown[]): R {
    const saved = slot.get();
    slot.set([...saved.filter((e) => e.storage !== this), { storage: this, value: store }]);
    try { return fn(...args); } finally { slot.set(saved); }
  }
  enterWith(store: T) { slot.set([...slot.get().filter((e) => e.storage !== this), { storage: this, value: store }]); }
  exit<R>(fn: () => R): R { const saved = slot.get(); slot.set(slot.get().filter((e) => e.storage !== this)); try { return fn(); } finally { slot.set(saved); } }
  disable() { slot.set(slot.get().filter((e) => e.storage !== this)); }
  static bind<F extends (...args: any[]) => any>(fn: F): F { return bindContext(fn); }
  static snapshot() { const saved = slot.get(); return <R>(fn: (...args: any[]) => R, ...args: unknown[]) => { const prev = slot.get(); slot.set(saved); try { return fn(...args); } finally { slot.set(prev); } }; }
}
/** Wraps a callback so it runs in the async context it was created in (timers, natives' sinks, promise reactions). */
export function bindContext<F extends (...args: any[]) => any>(fn: F): F {
  const saved = slot.get();
  if (!saved.length) return fn;
  return function (this: unknown, ...args: unknown[]) { const prev = slot.get(); slot.set(saved); try { return fn.apply(this, args); } finally { slot.set(prev); } } as F;
}
/**
 * The step driver T2c's lowering of `async function` calls: `__stellaAsync(function* () { … yield x … })`
 * awaits each yielded value and resumes the generator inside the context captured at the call.
 */
export function stellaAsync<T>(gen: Generator<unknown, T, unknown>): Promise<T> {
  const saved = slot.get();
  return new Promise<T>((resolve, reject) => {
    const step = (method: "next" | "throw", arg: unknown) => {
      const prev = slot.get();
      slot.set(saved);
      let r: IteratorResult<unknown, T>;
      try { r = gen[method](arg); } catch (e) { slot.set(prev); return reject(e); }
      slot.set(prev);
      if (r.done) return resolve(r.value);
      Promise.resolve(r.value).then((v) => step("next", v), (e) => step("throw", e));
    };
    step("next", undefined);
  });
}
export class AsyncResource {
  private readonly run = AsyncLocalStorage.snapshot();
  constructor(readonly type: string) {}
  runInAsyncScope<R>(fn: (...args: any[]) => R, thisArg?: unknown, ...args: unknown[]) { return this.run(() => fn.apply(thisArg, args)); }
  bind<F extends (...args: any[]) => any>(fn: F) { return ((...args: unknown[]) => this.runInAsyncScope(fn, undefined, ...args)) as F; }
  static bind<F extends (...args: any[]) => any>(fn: F) { return bindContext(fn); }
}

const lookupDns = (host: string, oOrCb: unknown, cb?: (e: Error | null, address?: unknown, family?: number) => void) => {
  const o = (typeof oOrCb === "object" && oOrCb ? oOrCb : {}) as { family?: number; all?: boolean };
  const done = (typeof oOrCb === "function" ? oOrCb : cb)!;
  N.net.lookup(host, (o.family ?? 0) as 0 | 4 | 6).then((list) => (o.all ? done(null, list) : done(null, list[0]?.address, list[0]?.family)), (e) => done(e));
};
export const dns = { lookup: lookupDns, promises: { lookup: (host: string, o: { family?: number; all?: boolean } = {}) => N.net.lookup(host, (o.family ?? 0) as 0 | 4 | 6).then((l) => (o.all ? l : l[0])) } };

export function createInterface(options: { input: Readable; crlfDelay?: number }) {
  const rl = new EventEmitter() as EventEmitter & { close(): void; [Symbol.asyncIterator](): AsyncIterator<string> };
  let rest = "";
  const lines: string[] = [];
  let wake: (() => void) | null = null;
  let closed = false;
  let iterating = false;
  const decoder = new StringDecoder("utf8");
  options.input.on("data", (chunk: Uint8Array | string) => {
    rest += decoder.write(chunk);
    let at: number;
    while ((at = rest.indexOf("\n")) >= 0) { const line = rest.slice(0, at).replace(/\r$/, ""); rest = rest.slice(at + 1); if (iterating) lines.push(line); rl.emit("line", line); }
    wake?.();
  });
  options.input.on("end", () => { rest += decoder.end(); if (rest) { if (iterating) lines.push(rest); rl.emit("line", rest); rest = ""; } rl.close(); });
  (options.input as { resume?: () => unknown }).resume?.();
  rl.close = () => { if (closed) return; closed = true; wake?.(); rl.emit("close"); };
  rl[Symbol.asyncIterator] = () => (iterating = true, {
    async next(): Promise<IteratorResult<string>> {
      for (;;) {
        if (lines.length) return { value: lines.shift()!, done: false };
        if (closed) return { value: undefined, done: true };
        await new Promise<void>((r) => (wake = r));
        wake = null;
      }
    },
  });
  return rl;
}

const workerRoutes = sinkRouter();
let workerSink = false;
const TAG = "\u0000";
const cloneError = (what: string) => Object.assign(new Error(`${what} could not be cloned.`), { name: "DataCloneError" });
const VIEWS: Record<string, new (b: ArrayBuffer) => ArrayBufferView> = { Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array, Int32Array, Uint32Array, Float32Array, Float64Array, BigInt64Array, BigUint64Array, DataView };
/** Structured-clone framing for worker messages: a JSON tree with tagged nodes plus the binary parts, in order. */
function encodeMessage(value: unknown, transfer: readonly unknown[]): [string, ArrayBuffer[]] {
  const buffers: ArrayBuffer[] = [];
  const open = new Set<object>();
  const bytesOf = (b: ArrayBuffer) => { buffers.push(transfer.includes(b) ? b : b.slice(0)); return buffers.length - 1; };
  const walk = (v: unknown): unknown => {
    if (v === null || typeof v === "boolean" || typeof v === "string") return v;
    if (typeof v === "number") return Number.isFinite(v) && !Object.is(v, -0) ? v : { [TAG]: "n", v: Object.is(v, -0) ? "-0" : String(v) };
    if (v === undefined) return { [TAG]: "u" };
    if (typeof v === "bigint") return { [TAG]: "bi", v: v.toString() };
    if (typeof v !== "object") throw cloneError(String(v));
    if (v instanceof ArrayBuffer) return { [TAG]: "ab", i: bytesOf(v) };
    if (ArrayBuffer.isView(v)) {
      const name = v instanceof DataView ? "DataView" : (Object.getPrototypeOf(Object.getPrototypeOf(v)) === Uint8Array.prototype ? "Uint8Array" : v.constructor.name);
      if (!VIEWS[name]) throw cloneError(name);
      const whole = v.byteOffset === 0 && v.byteLength === v.buffer.byteLength && transfer.includes(v.buffer);
      buffers.push(whole ? (v.buffer as ArrayBuffer) : (v.buffer as ArrayBuffer).slice(v.byteOffset, v.byteOffset + v.byteLength));
      return { [TAG]: "tv", t: name, i: buffers.length - 1 };
    }
    if (v instanceof Date) return { [TAG]: "d", v: v.getTime() };
    if (v instanceof RegExp) return { [TAG]: "re", s: v.source, f: v.flags };
    if (open.has(v)) throw cloneError("A cyclic object");
    open.add(v);
    try {
      if (Array.isArray(v)) return v.map(walk);
      if (v instanceof Map) return { [TAG]: "m", v: [...v].map(([k, x]) => [walk(k), walk(x)]) };
      if (v instanceof Set) return { [TAG]: "s", v: [...v].map(walk) };
      if (v instanceof Error) return { [TAG]: "e", n: v.name, m: v.message, s: v.stack ?? "" };
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(v)) {
        const x = (v as Record<string, unknown>)[k];
        if (typeof x === "function" || typeof x === "symbol") throw cloneError(typeof x === "function" ? "A function" : "A symbol");
        out[k] = walk(x);
      }
      return TAG in out ? { [TAG]: "o", v: out } : out;
    } finally { open.delete(v); }
  };
  return [JSON.stringify(walk(value)), buffers];
}
function decodeMessage(json: string, buffers: ArrayBuffer[] = []): unknown {
  const walk = (v: unknown): unknown => {
    if (v === null || typeof v !== "object") return v;
    if (Array.isArray(v)) return v.map(walk);
    const o = v as Record<string, any>;
    switch (o[TAG]) {
      case undefined: { const out: Record<string, unknown> = {}; for (const k of Object.keys(o)) out[k] = walk(o[k]); return out; }
      case "o": { const out: Record<string, unknown> = {}; for (const k of Object.keys(o.v)) out[k] = walk(o.v[k]); return out; }
      case "n": return o.v === "-0" ? -0 : Number(o.v);
      case "u": return undefined;
      case "bi": return BigInt(o.v);
      case "ab": return buffers[o.i];
      case "tv": return new VIEWS[o.t]!(buffers[o.i]!);
      case "d": return new Date(o.v);
      case "re": return new RegExp(o.s, o.f);
      case "m": return new Map(o.v.map(([k, x]: [unknown, unknown]) => [walk(k), walk(x)]));
      case "s": return new Set(o.v.map(walk));
      case "e": { const ctor = (globalThis as Record<string, any>)[o.n]; const e = typeof ctor === "function" && ctor.prototype instanceof Error ? new ctor(o.m) : new Error(o.m); if (!(e.name === o.n)) e.name = o.n; e.stack = o.s; return e; }
      default: return o;
    }
  };
  return walk(JSON.parse(json));
}
type WorkerOptions = { workerData?: unknown; env?: Record<string, string>; eval?: boolean; resourceLimits?: { maxOldGenerationSizeMb?: number } };
type EntryBuilder = (file: string) => Promise<string>;
const MODULE_ENTRY = /\.(m|c)?tsx?$|\.mjs$/;
const ESM_SYNTAX = /^\s*(import\s*[\w{*"']|export\s)/m;
function entryFile(entry: string | URL): string {
  if (entry instanceof URL) return fileURLToPath(entry);
  const text = String(entry);
  return text.startsWith("file:") ? fileURLToPath(text) : text;
}
function needsModuleFormat(file: string): boolean {
  if (MODULE_ENTRY.test(file)) return true;
  if (!/\.js$/.test(file)) return false;
  try { return ESM_SYNTAX.test(N.fs.readFileUtf8(file)); } catch { return false; }
}
export class Worker extends EventEmitter {
  private handle: number | undefined;
  private readonly outbox: [string, ArrayBuffer[]][] = [];
  private exitCode: number | undefined;
  private terminating = false;
  private readonly exitWaiters: ((code: number) => void)[] = [];
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onerror: ((e: Error) => void) | null = null;
  constructor(entry: string | URL, options: WorkerOptions = {}) {
    super();
    if (!workerSink) { N.worker.setSink(workerRoutes.sink); workerSink = true; }
    const file = options.eval ? String(entry) : entryFile(entry);
    if (options.eval || !needsModuleFormat(file)) { this.start(file, !!options.eval, options); return; }
    const builder = (globalThis as { __stellaWorkerEntryBuild?: EntryBuilder }).__stellaWorkerEntryBuild;
    if (!builder) throw Object.assign(new Error(`Worker entry ${file} is a module, and this VM has no module pipeline to build it`), { code: "ERR_WORKER_INIT_FAILED" });
    builder(file).then(
      (build) => {
        if (this.terminating) return this.exited(1);
        try {
          this.start(`globalThis.__stellaLinker.runEntry(${JSON.stringify(build)}, ${JSON.stringify(file)});`, true, options);
        } catch (error) {
          this.failStart(error instanceof Error ? error : new Error(String(error)));
        }
      },
      (error: unknown) => this.failStart(Object.assign(new Error(`Worker entry ${file} failed to build: ${error instanceof Error ? error.message : String(error)}`), { code: "ERR_WORKER_INIT_FAILED" })),
    );
  }
  /** A worker that never started: `error` (thrown when nothing listens, as Node does), then always `exit` 1. */
  private failStart(error: Error) {
    try {
      this.fail(error);
    } finally {
      this.exited(1);
    }
  }
  private start(entry: string, isSource: boolean, options: WorkerOptions) {
    const handle = N.worker.spawn(entry, JSON.stringify(options.workerData ?? null), options.env ? Object.entries(options.env).map(([k, v]) => `${k}=${v}`) : null, isSource, options.resourceLimits?.maxOldGenerationSizeMb);
    this.handle = handle;
    workerRoutes.on(handle, (kind, a, b) => {
      if (kind === "message") { const data = decodeMessage(a as string, b as ArrayBuffer[] | undefined); this.emit("message", data); this.onmessage?.({ data }); }
      else if (kind === "error") this.fail(new Error(String(a)));
      else if (kind === "exit") { workerRoutes.off(handle); this.exited(a as number); }
    });
    for (const [json, buffers] of this.outbox.splice(0)) N.worker.post(handle, json, buffers);
    if (this.terminating) N.worker.terminate(handle);
  }
  private fail(error: Error) {
    this.onerror?.(error);
    if (this.listenerCount("error") > 0 || !this.onerror) this.emit("error", error);
  }
  private exited(code: number) {
    if (this.exitCode !== undefined) return;
    this.exitCode = code;
    for (const r of this.exitWaiters.splice(0)) r(code);
    this.emit("exit", code);
  }
  postMessage(message: unknown, transfer: unknown[] = []) {
    const [json, buffers] = encodeMessage(message, transfer);
    if (this.handle === undefined) this.outbox.push([json, buffers]);
    else N.worker.post(this.handle, json, buffers);
  }
  /** Resolves with the exit code once the worker VM has stopped and its resources are released. */
  terminate(): Promise<number> {
    if (this.exitCode !== undefined) return Promise.resolve(this.exitCode);
    const exited = new Promise<number>((resolve) => this.exitWaiters.push(resolve));
    if (!this.terminating) { this.terminating = true; if (this.handle !== undefined) N.worker.terminate(this.handle); }
    return exited;
  }
  addEventListener(name: string, fn: (e: unknown) => void) { this.on(name, name === "message" ? (data: unknown) => fn({ data }) : fn); }
  removeEventListener(name: string, fn: (e: unknown) => void) { this.off(name, fn); }
  ref() { return this; }
  unref() { return this; }
}
class ParentPort extends EventEmitter {
  private listening = false;
  postMessage(message: unknown, transfer: unknown[] = []) { const [json, buffers] = encodeMessage(message, transfer); N.worker.parentPost!(json, buffers); }
  protected override _add(name: string | symbol, fn: (...args: any[]) => void, once: boolean, prepend: boolean) {
    if (name === "message" && !this.listening) { this.listening = true; N.worker.setParentSink!((json: string, buffers?: ArrayBuffer[]) => this.emit("message", decodeMessage(json, buffers))); }
    return super._add(name, fn, once, prepend);
  }
  addEventListener(name: string, fn: (e: unknown) => void) { this.on(name, name === "message" ? (data: unknown) => fn({ data }) : fn); }
  ref() { return this; }
  unref() { return this; }
  close() {}
}
const inWorker = !!N.worker.isWorker;
const parentPort = inWorker ? new ParentPort() : null;
export const workerThreads = { Worker, isMainThread: !inWorker, workerData: inWorker && N.worker.workerData ? JSON.parse(N.worker.workerData) : null, parentPort, threadId: 0 };
if (parentPort) {
  let onmessage: ((e: { data: unknown }) => void) | null = null;
  let listening = false;
  Object.defineProperty(globalThis, "onmessage", {
    configurable: true,
    get: () => onmessage,
    set(fn: ((e: { data: unknown }) => void) | null) {
      onmessage = fn;
      if (fn && !listening) { listening = true; parentPort.on("message", (data: unknown) => onmessage?.({ data })); }
    },
  });
  Object.assign(globalThis, {
    postMessage: (message: unknown, transfer?: unknown[]) => parentPort.postMessage(message, transfer),
    close: () => (globalThis as { process?: { exit(code?: number): void } }).process?.exit(0),
  });
}

export const ffi = new Proxy({} as Record<string, unknown>, {
  get(_t, key) {
    if (key === "FFIType") return new Proxy({}, { get: (_x, k) => String(k) });
    if (key === "suffix") return N.core.info.platform === "win32" ? "dll" : N.core.info.platform === "darwin" ? "dylib" : "so";
    return () => { throw new Error(`bun:ffi ${String(key)} is not available in the Hermes host: call __stellaNative.platform instead`); };
  },
});
