import { N, macrotask, queueTick, runTicks, setTickErrorReporter } from "./natives";

type Callback = (...args: unknown[]) => void;
type Scheduled = Timeout | Immediate;

const heap: Timeout[] = [];
let armedAt = Infinity;
let nextId = 1;
let seq = 0;
const live = new Map<number, Timeout>();

const less = (a: Timeout, b: Timeout) => a._due < b._due || (a._due === b._due && a._seq < b._seq);
function up(i: number) {
  const t = heap[i]!;
  while (i > 0) {
    const p = (i - 1) >> 1;
    if (!less(t, heap[p]!)) break;
    heap[i] = heap[p]!; heap[i]._index = i; i = p;
  }
  heap[i] = t; t._index = i;
}
function down(i: number) {
  const t = heap[i]!;
  for (;;) {
    const l = 2 * i + 1;
    if (l >= heap.length) break;
    const r = l + 1;
    const c = r < heap.length && less(heap[r]!, heap[l]!) ? r : l;
    if (!less(heap[c]!, t)) break;
    heap[i] = heap[c]!; heap[i]._index = i; i = c;
  }
  heap[i] = t; t._index = i;
}
function remove(t: Timeout) {
  const i = t._index;
  if (i < 0) return;
  const last = heap.pop()!;
  t._index = -1;
  if (last !== t) { heap[i] = last; last._index = i; up(i); down(last._index); }
}
function arm() {
  const head = heap[0];
  const due = head ? head._due : Infinity;
  if (due === armedAt) return;
  armedAt = due;
  N.core.setTimer(head ? Math.max(0, due - N.core.now()) : -1);
}

export type ContextWrap = <F extends Callback>(fn: F) => F;
let wrapContext: ContextWrap = (fn) => fn;
export const setContextWrapper = (wrap: ContextWrap) => { wrapContext = wrap; };

export class Timeout {
  /** @internal */ _due = 0;
  /** @internal */ _seq = 0;
  /** @internal */ _index = -1;
  /** @internal */ _fn: Callback;
  /** @internal */ readonly _id = nextId++;
  /** @internal */ _ref = true;
  constructor(fn: Callback, private readonly _ms: number, private readonly _args: unknown[], readonly _repeat: boolean) {
    this._fn = wrapContext(fn);
    live.set(this._id, this);
    this._schedule();
  }
  /** @internal */ _schedule() {
    this._due = N.core.now() + this._ms;
    this._seq = seq++;
    heap.push(this);
    up(heap.length - 1);
    arm();
  }
  /** @internal */ _fire() {
    if (this._repeat) this._schedule(); else live.delete(this._id);
    this._fn(...this._args);
  }
  refresh() { if (this._index >= 0) { remove(this); this._schedule(); } return this; }
  ref() { this._ref = true; return this; }
  unref() { this._ref = false; return this; }
  hasRef() { return this._ref; }
  close() { clearTimeout(this); return this; }
  [Symbol.toPrimitive]() { return this._id; }
}

class Immediate {
  /** @internal */ _cleared = false;
  constructor(readonly _fn: Callback, readonly _args: unknown[]) {}
  ref() { return this; }
  unref() { return this; }
  hasRef() { return true; }
}

let immediates: Immediate[] = [];
let tickRequested = false;

function onTimer() {
  armedAt = Infinity;
  const now = N.core.now();
  while (heap.length && heap[0]!._due <= now) {
    const t = heap[0]!;
    remove(t);
    macrotask(() => { try { t._fire(); } catch (error) { reportUncaught(error); } });
  }
  arm();
}
function onTick() {
  tickRequested = false;
  const run = immediates;
  immediates = [];
  for (const im of run) {
    if (im._cleared) continue;
    macrotask(() => { try { im._fn(...im._args); } catch (error) { reportUncaught(error); } });
  }
}
function reportUncaught(error: unknown) {
  const g = globalThis as { reportError?: (e: unknown) => void; process?: { emit?: (n: string, e: unknown) => boolean } };
  if (g.process?.emit?.("uncaughtException", error)) return;
  const host = g.reportError;
  if (typeof host === "function" && host !== reportUncaught) host(error);
  else console.error(error);
}
export function installLoop() {
  setTickErrorReporter(reportUncaught);
  N.core.setLoopSink((kind) => (kind === 3 ? runTicks() : kind === 2 ? onTick() : onTimer()));
}

const TIMEOUT_MAX = 2 ** 31 - 1;
function delayOf(ms: unknown): number {
  const after = 1 * (ms as number);
  return after >= 1 && after <= TIMEOUT_MAX ? after : 1;
}

export function setTimeout(fn: Callback, ms: unknown = 0, ...args: unknown[]): Timeout {
  return new Timeout(fn, delayOf(ms), args, false);
}
export function setInterval(fn: Callback, ms: unknown = 0, ...args: unknown[]): Timeout {
  return new Timeout(fn, delayOf(ms), args, true);
}
export function clearTimeout(t: Scheduled | number | string | undefined | null): void {
  if (t == null) return;
  if (t instanceof Immediate) { t._cleared = true; return; }
  const timer = t instanceof Timeout ? t : live.get(Number(t));
  if (!timer) return;
  live.delete(timer._id);
  if (timer._index >= 0) { remove(timer); arm(); }
}
export const clearInterval = clearTimeout;
export function setImmediate(fn: Callback, ...args: unknown[]): Immediate {
  const im = new Immediate(wrapContext(fn), args);
  immediates.push(im);
  if (!tickRequested) { tickRequested = true; N.core.requestTick(); }
  return im;
}
export const clearImmediate = (im: Immediate | undefined | null) => { if (im) im._cleared = true; };
export const queueMicrotask: (fn: () => void) => void =
  (globalThis as { queueMicrotask?: (fn: () => void) => void }).queueMicrotask ?? ((fn) => void Promise.resolve().then(fn));
export const nextTick = (fn: Callback, ...args: unknown[]) => queueTick(wrapContext(() => fn(...args)));
/** Live timers by kind, for the idle checks (what keeps the JS thread waking). */
export const timerStats = () => ({ timers: heap.length, repeating: heap.filter((t) => t._repeat).length, immediates: immediates.length });

export const promises = {
  setTimeout: <T>(ms?: number, value?: T, options?: { signal?: AbortSignal }) =>
    new Promise<T>((resolve, reject) => {
      const signal = options?.signal;
      if (signal?.aborted) return reject(signal.reason);
      const t = setTimeout(() => resolve(value as T), ms);
      signal?.addEventListener("abort", () => { clearTimeout(t); reject(signal.reason); }, { once: true });
    }),
  setImmediate: <T>(value?: T) => new Promise<T>((resolve) => setImmediate(() => resolve(value as T))),
};