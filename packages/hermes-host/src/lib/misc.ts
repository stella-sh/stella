import { Buffer } from "./buffer";
import { N, sinkRouter, view } from "./natives";
import { EventEmitter } from "./events";
import { fileURLToPath } from "./url";
import { Readable, Transform } from "./stream";
import type { SqlValue, ZlibKind } from "../native";

const level = (o?: { level?: number }) => o?.level ?? -1;
const oneShot = (kind: ZlibKind) => (data: string | ArrayBufferView, o?: { level?: number }) => Buffer.from(N.zlib.process(kind, typeof data === "string" ? Buffer.from(data) : view(data), level(o)));
const callback = (kind: ZlibKind) => (data: string | ArrayBufferView, oOrCb: unknown, cb?: (e: Error | null, r?: Buffer) => void) => {
  const done = (typeof oOrCb === "function" ? oOrCb : cb) as (e: Error | null, r?: Buffer) => void;
  N.zlib.processAsync(kind, typeof data === "string" ? Buffer.from(data) : view(data), level(oOrCb as { level?: number })).then((r) => done(null, Buffer.from(r)), (e) => done(e));
};
const streaming = (kind: ZlibKind) => (o?: { level?: number }) => {
  const h = N.zlib.create(kind, level(o));
  return new Transform({
    transform(chunk, _e, cb) { try { const out = N.zlib.push(h, view(chunk as Uint8Array), false); cb(null, out.byteLength ? Buffer.from(out) : null); } catch (e) { cb(e as Error); } },
    flush(cb) { try { const out = N.zlib.push(h, new Uint8Array(0), true); cb(null, out.byteLength ? Buffer.from(out) : null); } catch (e) { cb(e as Error); } },
  });
};
export const zlib = {
  deflateSync: oneShot("deflate"), deflateRawSync: oneShot("deflateRaw"), gzipSync: oneShot("gzip"), inflateSync: oneShot("inflate"), inflateRawSync: oneShot("inflateRaw"), gunzipSync: oneShot("gunzip"),
  brotliCompressSync: oneShot("brotliCompress"), brotliDecompressSync: oneShot("brotliDecompress"),
  deflate: callback("deflate"), deflateRaw: callback("deflateRaw"), gzip: callback("gzip"), inflate: callback("inflate"), inflateRaw: callback("inflateRaw"), gunzip: callback("gunzip"), brotliDecompress: callback("brotliDecompress"),
  createDeflate: streaming("deflate"), createDeflateRaw: streaming("deflateRaw"), createGzip: streaming("gzip"), createInflate: streaming("inflate"), createInflateRaw: streaming("inflateRaw"), createGunzip: streaming("gunzip"), createBrotliDecompress: streaming("brotliDecompress"),
  crc32: (data: string | ArrayBufferView, initial = 0) => N.zlib.crc32(typeof data === "string" ? data : view(data), initial),
  constants: { Z_NO_FLUSH: 0, Z_SYNC_FLUSH: 2, Z_FINISH: 4, Z_BEST_SPEED: 1, Z_BEST_COMPRESSION: 9, Z_DEFAULT_COMPRESSION: -1, BROTLI_PARAM_QUALITY: 1 },
};

type Params = SqlValue[] | Record<string, SqlValue> | null;
const params = (args: unknown[]): Params => (args.length === 0 ? null : args.length === 1 && args[0] !== null && typeof args[0] === "object" && !(args[0] instanceof Uint8Array) ? (args[0] as Params) : (args as SqlValue[]));
class Statement {
  private safe = false;
  constructor(readonly db: Database, readonly handle: number, readonly source: string) {}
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
  finalize() { N.sqlite.finalize(this.handle); }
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
  }
  prepare(sql: string) { return new Statement(this, N.sqlite.prepare(this.handle, sql), sql); }
  query(sql: string) { let s = this.cache.get(sql); if (!s) this.cache.set(sql, (s = this.prepare(sql))); return s; }
  exec(sql: string, ...args: unknown[]) { if (args.length) { this.prepare(sql).run(...args); return; } N.sqlite.exec(this.handle, sql); }
  run(sql: string, ...args: unknown[]) { return args.length ? this.prepare(sql).run(...args) : (N.sqlite.exec(this.handle, sql), { changes: 0, lastInsertRowid: 0 }); }
  get inTransaction() { return N.sqlite.inTransaction(this.handle); }
  transaction<A extends unknown[], R>(fn: (...args: A) => R) {
    const run = (mode: string) => (...args: A): R => {
      N.sqlite.exec(this.handle, `BEGIN ${mode}`);
      try { const r = fn(...args); N.sqlite.exec(this.handle, "COMMIT"); return r; } catch (e) { N.sqlite.exec(this.handle, "ROLLBACK"); throw e; }
    };
    return Object.assign(run("DEFERRED"), { deferred: run("DEFERRED"), immediate: run("IMMEDIATE"), exclusive: run("EXCLUSIVE") });
  }
  close() { for (const s of this.cache.values()) s.finalize(); this.cache.clear(); N.sqlite.close(this.handle); }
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
  options.input.on("data", (chunk: Uint8Array | string) => {
    rest += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    let at: number;
    while ((at = rest.indexOf("\n")) >= 0) { const line = rest.slice(0, at).replace(/\r$/, ""); rest = rest.slice(at + 1); if (iterating) lines.push(line); rl.emit("line", line); }
    wake?.();
  });
  options.input.on("end", () => { if (rest) { if (iterating) lines.push(rest); rl.emit("line", rest); rest = ""; } rl.close(); });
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
export class Worker extends EventEmitter {
  private readonly handle: number;
  constructor(entry: string | URL, options: { workerData?: unknown; env?: Record<string, string>; eval?: boolean } = {}) {
    super();
    if (!workerSink) { N.worker.setSink(workerRoutes.sink); workerSink = true; }
    this.handle = N.worker.spawn(String(entry instanceof URL ? fileURLToPath(entry) : entry), JSON.stringify(options.workerData ?? null), options.env ? Object.entries(options.env).map(([k, v]) => `${k}=${v}`) : null, !!options.eval);
    workerRoutes.on(this.handle, (kind, a) => {
      if (kind === "message") { const data = JSON.parse(a as string); this.emit("message", data); (this as unknown as { onmessage?: (e: { data: unknown }) => void }).onmessage?.({ data }); }
      else if (kind === "error") this.emit("error", new Error(String(a)));
      else if (kind === "exit") { workerRoutes.off(this.handle); this.emit("exit", a); }
    });
  }
  postMessage(message: unknown, transfer: ArrayBuffer[] = []) { N.worker.post(this.handle, JSON.stringify(message), transfer); }
  terminate() { N.worker.terminate(this.handle); return Promise.resolve(0); }
  addEventListener(name: string, fn: (e: unknown) => void) { this.on(name, name === "message" ? (data: unknown) => fn({ data }) : fn); }
  removeEventListener(name: string, fn: (e: unknown) => void) { this.off(name, fn); }
  ref() { return this; }
  unref() { return this; }
}
class ParentPort extends EventEmitter {
  private listening = false;
  postMessage(message: unknown, transfer: ArrayBuffer[] = []) { N.worker.parentPost!(JSON.stringify(message), transfer); }
  protected override _add(name: string | symbol, fn: (...args: any[]) => void, once: boolean, prepend: boolean) {
    if (name === "message" && !this.listening) { this.listening = true; N.worker.setParentSink!((json: string) => this.emit("message", JSON.parse(json))); }
    return super._add(name, fn, once, prepend);
  }
  addEventListener(name: string, fn: (e: unknown) => void) { this.on(name, name === "message" ? (data: unknown) => fn({ data }) : fn); }
  ref() { return this; }
  unref() { return this; }
  close() {}
}
const inWorker = !!N.worker.isWorker;
export const workerThreads = { Worker, isMainThread: !inWorker, workerData: inWorker && N.worker.workerData ? JSON.parse(N.worker.workerData) : null, parentPort: inWorker ? new ParentPort() : null, threadId: 0 };

export const ffi = new Proxy({} as Record<string, unknown>, {
  get(_t, key) {
    if (key === "FFIType") return new Proxy({}, { get: (_x, k) => String(k) });
    if (key === "suffix") return N.core.info.platform === "win32" ? "dll" : N.core.info.platform === "darwin" ? "dylib" : "so";
    return () => { throw new Error(`bun:ffi ${String(key)} is not available in the Hermes host: call __stellaNative.platform instead`); };
  },
});

export class StringDecoder {
  private readonly decoder: TextDecoder;
  constructor(readonly encoding = "utf8") { this.decoder = new TextDecoder(encoding === "utf8" || encoding === "utf-8" ? "utf-8" : encoding); }
  write(b: Uint8Array) { return this.encoding.startsWith("utf") && this.encoding !== "utf16le" ? this.decoder.decode(b, { stream: true }) : Buffer.from(b).toString(this.encoding); }
  end(b?: Uint8Array) { return (b ? this.write(b) : "") + (this.encoding.startsWith("utf") ? this.decoder.decode() : ""); }
}