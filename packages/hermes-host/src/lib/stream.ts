import { EventEmitter } from "./events";
import { Buffer } from "./buffer";
import { nextTick } from "./timers";
import { StringDecoder } from "./string_decoder";

type Cb = (error?: Error | null) => void;
type Opts = { highWaterMark?: number; objectMode?: boolean; encoding?: string; autoDestroy?: boolean; emitClose?: boolean; allowHalfOpen?: boolean; read?: (this: Readable, size: number) => void; write?: (this: Writable, chunk: any, enc: string, cb: Cb) => void; final?: (this: Writable, cb: Cb) => void; destroy?: (error: Error | null, cb: Cb) => void; transform?: (this: Transform, chunk: any, enc: string, cb: (e?: Error | null, data?: any) => void) => void; flush?: (this: Transform, cb: (e?: Error | null, data?: any) => void) => void };

export class Stream extends EventEmitter {
  pipe<T extends Writable>(dest: T, options?: { end?: boolean }): T {
    const src = this as unknown as Readable;
    src.on("data", (chunk: unknown) => { if (dest.write(chunk) === false) { src.pause(); dest.once("drain", () => src.resume()); } });
    if (options?.end !== false) src.on("end", () => dest.end());
    dest.emit("pipe", src);
    return dest;
  }
}

export class Readable extends Stream {
  readable = true;
  readableEnded = false;
  destroyed = false;
  readableObjectMode: boolean;
  private buffer: unknown[] = [];
  private flowing: boolean | null = null;
  private ended = false;
  private reading = false;
  private encoding: string | null = null;
  private decoder: StringDecoder | null = null;
  constructor(private readonly opts: Opts = {}) {
    super();
    this.readableObjectMode = !!opts.objectMode;
    if (opts.encoding) this.setEncoding(opts.encoding);
    if (opts.read) this._read = opts.read.bind(this);
    if (opts.destroy) this._destroy = opts.destroy;
  }
  static from(iterable: Iterable<unknown> | AsyncIterable<unknown>, options?: Opts) {
    const it = (iterable as AsyncIterable<unknown>)[Symbol.asyncIterator]?.() ?? (iterable as Iterable<unknown>)[Symbol.iterator]();
    return new Readable({ objectMode: true, ...options, async read() { try { const r = await it.next(); this.push(r.done ? null : r.value); } catch (e) { this.destroy(e as Error); } } });
  }
  /** A Web ReadableStream over `readable`, reading only as the consumer asks; cancelling it destroys `readable`. */
  static toWeb(readable: Readable): ReadableStream<Uint8Array> {
    let wake: (() => void) | null = null;
    const settle = () => { const w = wake; wake = null; w?.(); };
    readable.pause();
    return new (globalThis.ReadableStream as typeof ReadableStream<Uint8Array>)({
      start(c) {
        readable.on("data", (d: Uint8Array | string) => { readable.pause(); c.enqueue(typeof d === "string" ? Buffer.from(d) : d); settle(); });
        readable.on("end", () => { c.close(); settle(); });
        readable.on("error", (e: unknown) => { c.error(e); settle(); });
      },
      pull() { return new Promise<void>((resolve) => { wake = resolve; readable.resume(); }); },
      cancel() { readable.destroy(); settle(); },
    });
  }
  /** A Node Readable over a Web ReadableStream, pulling one chunk per read; destroying it cancels the stream. */
  static fromWeb(stream: ReadableStream<unknown>, options?: { objectMode?: boolean; encoding?: string }): Readable {
    const reader = stream.getReader();
    return new Readable({
      objectMode: options?.objectMode,
      encoding: options?.encoding,
      async read() {
        try {
          const { value, done } = await reader.read();
          if (done) this.push(null);
          else this.push(value instanceof Uint8Array ? Buffer.from(value.buffer, value.byteOffset, value.byteLength) : value);
        } catch (error) { this.destroy(error as Error); }
      },
      destroy(error, cb) { reader.cancel(error ?? undefined).then(() => cb(error), () => cb(error)); },
    });
  }  _read(_size: number) {}
  _destroy(error: Error | null, cb: Cb) { cb(error); }
  setEncoding(enc: string) {
    const decoder = new StringDecoder(enc);
    this.decoder = decoder;
    this.encoding = decoder.encoding;
    this.buffer = this.buffer.map((c) => (c instanceof Uint8Array ? decoder.write(c) : c)).filter((c) => c !== "");
    return this;
  }
  push(chunk: unknown): boolean {
    if (chunk === null) {
      const tail = this.decoder?.end();
      if (tail) this.deliver(tail);
      this.ended = true;
      this.maybeEnd();
      return false;
    }
    if (this.destroyed) return false;
    const value = this.decoder && chunk instanceof Uint8Array ? this.decoder.write(chunk) : !this.readableObjectMode && typeof chunk === "string" && !this.encoding ? Buffer.from(chunk) : chunk;
    if (value !== "" || !this.decoder) this.deliver(value);
    this.reading = false;
    if (this.flowing) nextTick(() => this.pull());
    return this.buffer.length < (this.opts.highWaterMark ?? 16);
  }
  private deliver(value: unknown) {
    if (this.flowing) this.emit("data", value);
    else { this.buffer.push(value); this.emit("readable"); }
  }  unshift(chunk: unknown) { this.buffer.unshift(chunk); }
  private pull() {
    if (this.reading || this.ended || this.destroyed || this.flowing === false) return;
    this.reading = true;
    this._read(this.opts.highWaterMark ?? 65536);
  }
  private maybeEnd() {
    if (this.destroyed || !this.ended || this.buffer.length || this.readableEnded) return;
    if (this.flowing === null && this.listenerCount("end") === 0 && this.listenerCount("data") === 0) return;
    this.readableEnded = true;
    nextTick(() => {
      this.endEmitted = true;
      this.emit("end");
      if (this.opts.autoDestroy !== false && this.writableSideDone()) this.destroy();
    });
  }
  protected endEmitted = false;
  protected writableSideDone() { return true; }
  read(): unknown {
    const v = this.buffer.length ? this.buffer.shift() : null;
    if (!this.buffer.length) { this.maybeEnd(); this.pull(); }
    return v;
  }
  protected override _add(name: string | symbol, fn: (...a: any[]) => void, once: boolean, prepend: boolean) {
    super._add(name, fn, once, prepend);
    if (name === "data" && this.flowing !== false) this.resume();
    if (name === "readable") nextTick(() => this.pull());
    if (name === "end") this.maybeEnd();
    return this;
  }
  pause() { this.flowing = false; return this; }
  resume() {
    this.flowing = true;
    nextTick(() => {
      while (this.flowing && this.buffer.length) this.emit("data", this.buffer.shift());
      if (this.ended) this.maybeEnd(); else this.pull();
    });
    return this;
  }
  isPaused() { return this.flowing === false; }
  destroy(error?: Error | null) {
    if (this.destroyed) return this;
    this.destroyed = true;
    this.readable = false;
    this._destroy(error ?? null, (e) => nextTick(() => { if (e) this.emit("error", e); if (this.opts.emitClose !== false) this.emit("close"); }));
    return this;
  }
  async *[Symbol.asyncIterator](): AsyncGenerator<any> {
    const queue: unknown[] = [];
    let done = false, failure: unknown = null, wake: (() => void) | null = null;
    this.on("data", (c) => { queue.push(c); wake?.(); });
    this.on("end", () => { done = true; wake?.(); });
    this.on("error", (e) => { failure = e; wake?.(); });
    for (;;) {
      if (failure) throw failure;
      if (queue.length) { yield queue.shift(); continue; }
      if (done) return;
      await new Promise<void>((r) => (wake = r));
      wake = null;
    }
  }
}

export class Writable extends Stream {
  writable = true;
  writableEnded = false;
  writableFinished = false;
  destroyed = false;
  private inFlight = 0;
  private queue: Array<() => void> = [];
  private busy = false;
  private needDrain = false;
  constructor(private readonly wopts: Opts = {}) {
    super();
    if (wopts.write) this._write = wopts.write.bind(this);
    if (wopts.final) this._final = wopts.final.bind(this);
    if (wopts.destroy) this._destroy = wopts.destroy.bind(this);
  }
  _write(_chunk: unknown, _enc: string, cb: Cb) { cb(); }
  _final(cb: Cb) { cb(); }
  _destroy(error: Error | null, cb: Cb) { cb(error); }
  write(chunk: unknown, encOrCb?: string | Cb, cb?: Cb): boolean {
    const done = typeof encOrCb === "function" ? encOrCb : cb;
    const enc = typeof encOrCb === "string" ? encOrCb : "utf8";
    if (this.destroyed) {
      const error = Object.assign(new Error("Cannot call write after a stream was destroyed"), { code: "ERR_STREAM_DESTROYED" });
      nextTick(() => done?.(error));
      return false;
    }
    this.inFlight++;
    this.queue.push(() => this._write(chunk, enc, (error) => {
      this.inFlight--; this.busy = false;
      if (error) { done?.(error); this.destroy(error); return; }
      done?.(null);
      if (this.inFlight === 0 && this.needDrain) { this.needDrain = false; this.emit("drain"); }
      this.flush();
    }));
    this.flush();
    const ok = this.inFlight < (this.wopts.highWaterMark ?? 16);
    if (!ok) this.needDrain = true;
    return ok;
  }
  private flush() {
    if (this.busy || this.destroyed) return;
    const next = this.queue.shift();
    if (next) { this.busy = true; next(); return; }
    if (this.writableEnded && !this.writableFinished && this.inFlight === 0) {
      this.writableFinished = true;
      this._final((error) => nextTick(() => { if (error) this.destroy(error); else { this.emit("finish"); if (this.wopts.autoDestroy !== false) this.destroy(); } }));
    }
  }
  end(chunk?: unknown, encOrCb?: string | Cb, cb?: Cb) {
    const done = typeof chunk === "function" ? (chunk as Cb) : typeof encOrCb === "function" ? encOrCb : cb;
    if (chunk != null && typeof chunk !== "function") this.write(chunk, typeof encOrCb === "string" ? encOrCb : undefined);
    if (done) this.once("finish", () => done());
    this.writableEnded = true;
    this.flush();
    return this;
  }
  cork() {}
  uncork() {}
  setDefaultEncoding() { return this; }
  destroy(error?: Error | null) {
    if (this.destroyed) return this;
    this.destroyed = true;
    this.writable = false;
    this._destroy(error ?? null, (e) => nextTick(() => { if (e) this.emit("error", e); if (this.wopts.emitClose !== false) this.emit("close"); }));
    return this;
  }
}

export class Duplex extends Readable {
  writable = true;
  private readonly w: Writable;
  private finishEmitted = false;
  constructor(opts: Opts = {}) {
    super(opts);
    const self = this;
    this.w = new Writable({ highWaterMark: opts.highWaterMark, objectMode: opts.objectMode, autoDestroy: false, emitClose: false, write(chunk, enc, cb) { self._write(chunk, enc, cb); }, final(cb) { self._final(cb); } });
    this.w.on("finish", () => {
      this.finishEmitted = true;
      this.emit("finish");
      if (opts.autoDestroy !== false && (this.endEmitted || !this.readable)) this.destroy();
    });
    if (opts.allowHalfOpen === false) this.once("end", () => { if (!this.writableEnded) this.end(); });
    this.w.on("drain", () => this.emit("drain"));
    this.w.on("error", (e: Error) => this.destroy(e));
    if (opts.write) this._write = opts.write.bind(this as unknown as Writable);
    if (opts.final) this._final = opts.final.bind(this as unknown as Writable);
  }
  _write(_chunk: unknown, _enc: string, cb: Cb) { cb(); }
  _final(cb: Cb) { cb(); }
  write(chunk: unknown, encOrCb?: string | Cb, cb?: Cb) { return this.w.write(chunk, encOrCb, cb); }
  end(chunk?: unknown, encOrCb?: string | Cb, cb?: Cb) { this.w.end(chunk, encOrCb, cb); return this; }
  get writableEnded() { return this.w.writableEnded; }
  get writableFinished() { return this.finishEmitted; }
  protected override writableSideDone() { return this.finishEmitted || !this.writable; }
  override destroy(error?: Error | null) {
    if (this.destroyed) return this;
    this.writable = false;
    this.w.destroy();
    return super.destroy(error);
  }
}

export class Transform extends Duplex {
  constructor(opts: Opts = {}) {
    super(opts);
    if (opts.transform) this._transform = opts.transform.bind(this);
    if (opts.flush) this._flush = opts.flush.bind(this);
  }
  _transform(chunk: unknown, _enc: string, cb: (e?: Error | null, data?: unknown) => void) { cb(null, chunk); }
  _flush(cb: (e?: Error | null, data?: unknown) => void) { cb(); }
  override _write(chunk: unknown, enc: string, cb: Cb) { this._transform(chunk, enc, (e, data) => { if (data != null) this.push(data); cb(e); }); }
  override _final(cb: Cb) { this._flush((e, data) => { if (e) return cb(e); if (data != null) this.push(data); this.push(null); cb(); }); }
}
export class PassThrough extends Transform {}

export function finished(stream: EventEmitter, cb: Cb) {
  let called = false;
  const done = (e?: Error | null) => { if (!called) { called = true; cb(e); } };
  stream.once("end", () => done());
  stream.once("finish", () => done());
  stream.once("error", (e: Error) => done(e));
  stream.once("close", () => done());
  return () => {};
}
export function pipeline(...args: any[]): any {
  const cb = typeof args[args.length - 1] === "function" ? (args.pop() as Cb) : null;
  const streams = args as Stream[];
  for (let i = 0; i < streams.length - 1; i++) streams[i]!.pipe(streams[i + 1] as Writable);
  const last = streams[streams.length - 1]!;
  const p = new Promise<void>((resolve, reject) => {
    for (const s of streams) s.once("error", reject);
    finished(last, (e) => (e ? reject(e) : resolve()));
  });
  if (cb) p.then(() => cb(), cb);
  return cb ? last : p;
}
export const promises = { pipeline: (...streams: Stream[]) => pipeline(...streams) as Promise<void>, finished: (s: Stream) => new Promise<void>((res, rej) => finished(s, (e) => (e ? rej(e) : res()))) };
export default Object.assign(Stream, { Stream, Readable, Writable, Duplex, Transform, PassThrough, pipeline, finished, promises });