import type { StellaNative } from "../native";

export const N: StellaNative = globalThis.__stellaNative;
/** Frees a native handle once the JS object that owns it is collected, as Bun's GC finalizes its native objects. */
export function collector(free: (handle: number) => void) {
  const registry = new FinalizationRegistry<number>((handle) => { try { free(handle); } catch {} });
  return { track(owner: object, handle: number) { registry.register(owner, handle, owner); }, untrack(owner: object) { registry.unregister(owner); } };
}
const bytesOf = (b: ArrayBuffer | ArrayBufferView) => (b instanceof Uint8Array ? b : b instanceof ArrayBuffer ? new Uint8Array(b) : new Uint8Array(b.buffer, b.byteOffset, b.byteLength));
/** Bytes at the end of `b` that start an incomplete UTF-8 sequence (held back by a streaming decode). */
const incompleteTail = (b: Uint8Array) => {
  for (let i = 1; i <= Math.min(3, b.length); i++) {
    const c = b[b.length - i]!;
    if ((c & 0xc0) === 0x80) continue;
    const need = c >= 0xf0 ? 4 : c >= 0xe0 ? 3 : c >= 0xc0 ? 2 : 1;
    return need > i ? i : 0;
  }
  return 0;
};
class TextEncoderNative {
  readonly encoding = "utf-8";
  encode(text = "") { return new Uint8Array(N.core.utf8Encode(String(text))); }
  encodeInto(text: string, target: Uint8Array) { const b = this.encode(text); const n = Math.min(b.length, target.length); target.set(b.subarray(0, n)); return { read: n === b.length ? text.length : N.core.utf8Decode(b.subarray(0, n)).length, written: n }; }
}
class TextDecoderNative {
  readonly encoding: string;
  readonly fatal: boolean;
  readonly ignoreBOM: boolean;
  private pending: Uint8Array | null = null;
  private started = false;
  constructor(label = "utf-8", options?: { fatal?: boolean; ignoreBOM?: boolean }) {
    const l = String(label).toLowerCase();
    if (l !== "utf-8" && l !== "utf8" && l !== "unicode-1-1-utf-8") throw new RangeError(`The "${label}" encoding is not supported`);
    this.encoding = "utf-8";
    this.fatal = !!options?.fatal;
    this.ignoreBOM = !!options?.ignoreBOM;
  }
  decode(input?: ArrayBuffer | ArrayBufferView, options?: { stream?: boolean }) {
    let b = input === undefined ? new Uint8Array(0) : bytesOf(input);
    if (this.pending) { const joined = new Uint8Array(this.pending.length + b.length); joined.set(this.pending); joined.set(b, this.pending.length); b = joined; this.pending = null; }
    if (options?.stream) { const tail = incompleteTail(b); if (tail) { this.pending = b.slice(b.length - tail); b = b.subarray(0, b.length - tail); } }
    const first = !this.started;
    this.started = !!options?.stream && (this.started || b.length > 0);
    if (first && !this.ignoreBOM && b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) b = b.subarray(3);
    return b.length ? N.core.utf8Decode(b, this.fatal) : "";
  }
}
const g = globalThis as Record<string, unknown>;
if (typeof g.TextEncoder !== "function") g.TextEncoder = TextEncoderNative;
if (typeof g.TextDecoder !== "function") g.TextDecoder = TextDecoderNative;
let encoder: TextEncoder | null = null;
let decoder: TextDecoder | null = null;
export const utf8 = (s: string) => (encoder ??= new TextEncoder()).encode(s);
export const fromUtf8 = (b: Uint8Array | ArrayBuffer) => (decoder ??= new TextDecoder()).decode(b);
export const view = (b: ArrayBuffer | ArrayBufferView): Uint8Array =>
  b instanceof Uint8Array ? b : b instanceof ArrayBuffer ? new Uint8Array(b) : new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
/** Node's Error for a code the shim itself detects (the natives make their own). */
export function nodeError(code: string, syscall: string, path?: string, message?: string): Error & { code: string; syscall: string; path?: string } {
  const text = message ?? ({ ENOENT: "no such file or directory", EEXIST: "file already exists", ENOTDIR: "not a directory", EISDIR: "illegal operation on a directory", EINVAL: "invalid argument", ENOTSUP: "operation not supported" } as Record<string, string>)[code] ?? code;
  const error = new Error(`${code}: ${text}, ${syscall}${path ? ` '${path}'` : ""}`) as Error & { code: string; syscall: string; path?: string; errno: number };
  error.code = code; error.syscall = syscall; error.errno = -1;
  if (path !== undefined) error.path = path;
  return error;
}
const tickQueue: (() => void)[] = [];
let macrotaskDepth = 0;
let drainRequested = false;
let reportTickError: (error: unknown) => void = (error) => console.error(error);
export const setTickErrorReporter = (report: (error: unknown) => void) => { reportTickError = report; };
/** Runs Node's nextTick queue, including ticks queued while it runs. */
export function runTicks(): number {
  drainRequested = false;
  const ran = tickQueue.length;
  for (let i = 0; i < tickQueue.length; i++) {
    try { tickQueue[i]!(); } catch (error) { reportTickError(error); }
  }
  tickQueue.length = 0;
  return ran;
}
/** Runs one macrotask callback (timer, immediate, native event) and then the ticks it queued, before the VM's microtask checkpoint. */
export function macrotask(fn: () => void) {
  macrotaskDepth++;
  try { fn(); } catch (error) { reportTickError(error); } finally { if (--macrotaskDepth === 0 && tickQueue.length) runTicks(); }
}
/** process.nextTick: inside a macrotask the queue runs when it returns; from a microtask, after the microtask queue drains. */
export function queueTick(fn: () => void) {
  tickQueue.push(fn);
  if (macrotaskDepth > 0 || drainRequested) return;
  drainRequested = true;
  if (N.core.requestDrain) N.core.requestDrain();
  else queueMicrotask(runTicks);
}
export function sinkRouter(): { sink: (h: number, kind: string, a?: unknown, b?: unknown, c?: unknown, d?: unknown) => void; on: (h: number, fn: (kind: string, a?: any, b?: any, c?: any, d?: any) => void) => void; off: (h: number) => void } {
  const routes = new Map<number, (kind: string, a?: unknown, b?: unknown, c?: unknown, d?: unknown) => void>();
  return {
    sink: (h, kind, a, b, c, d) => { const route = routes.get(h); if (route) macrotask(() => route(kind, a, b, c, d)); },
    on: (h, fn) => void routes.set(h, fn),
    off: (h) => void routes.delete(h),
  };
}