import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { nativeClearInterval, nativeClearTimeout, nativeSetInterval, nativeSetTimeout } from "../kernel/native-timers";
import { NATIVE_FRAME, TRANSPARENT_FRAME } from "./transparent-frames";

type Disposer = () => void;

type Generation = {
  root?: string;
  id: number;
  retired: boolean;
  disposers: Set<Disposer>;
  due: { at: number; run: () => void }[];
  listeners: Map<string, ListenerRecord[]>;
  listenerCount: number;
  sweepAt: number;
  handed: { standIns: WeakMap<Function, Function>; targets: WeakMap<Function, Function> } | null;
};

type ListenerRecord = { target: WeakRef<object>; listener: WeakRef<object>; type: string; capture: boolean; dispose: Disposer };

const generations = new Map<number, Generation>();
const retiredIntervals: Array<[number, number]> = [];
const RETIRED_GENERATION: Generation = {
  id: -1,
  retired: true,
  disposers: new Set(),
  due: [],
  listeners: new Map(),
  listenerCount: 0,
  sweepAt: 0,
  handed: null,
};

function isRetiredGenerationId(id: number): boolean {
  let lo = 0;
  let hi = retiredIntervals.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const interval = retiredIntervals[mid]!;
    if (id < interval[0]) hi = mid - 1;
    else if (id > interval[1]) lo = mid + 1;
    else return true;
  }
  return false;
}

function recordRetiredGenerationId(id: number): void {
  const n = retiredIntervals.length;
  if (n > 0) {
    const last = retiredIntervals[n - 1]!;
    if (id === last[1] + 1) {
      last[1] = id;
      return;
    }
    if (id > last[1] + 1) {
      retiredIntervals.push([id, id]);
      return;
    }
  } else {
    retiredIntervals.push([id, id]);
    return;
  }
  let lo = 0;
  let hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (retiredIntervals[mid]![0] < id) lo = mid + 1;
    else hi = mid;
  }
  const prev = lo > 0 ? retiredIntervals[lo - 1]! : null;
  const next = lo < n ? retiredIntervals[lo]! : null;
  if ((prev && id <= prev[1]) || (next && id >= next[0])) return;
  const mergePrev = prev !== null && prev[1] + 1 === id;
  const mergeNext = next !== null && id + 1 === next[0];
  if (mergePrev && mergeNext) {
    prev[1] = next[1];
    retiredIntervals.splice(lo, 1);
  } else if (mergePrev) {
    prev[1] = id;
  } else if (mergeNext) {
    next[0] = id;
  } else {
    retiredIntervals.splice(lo, 0, [id, id]);
  }
}
const INERT_TIMER = (() => {
  const handle = {
    ref() { return handle; },
    unref() { return handle; },
    refresh() { return handle; },
    hasRef() { return false; },
    [Symbol.toPrimitive]() { return 0; },
  };
  return handle;
})();
const GENERATION_FRAME = /\?swap=(\d+)/;
const STACK_FRAME = /^\s+at |@/;
const FILE_FRAME = /([^\s(]+\?swapfile):(\d+):\d+/;
const BUNDLE_FRAME = /\?swapbundle=([\w-]+)/;
// A boot bundle's tag stays mapped after its generation retires, so a stale callback from it still finds it retired.
const bundleOwners = new Map<string, number>();
type FileOwner = (line: number) => number | undefined;
const fileLines = new Map<string, FileOwner[]>();
const BUNDLE_POS = /:(\d+):(\d+)\)?$/;
type HostBundleTransparent = { file: string; transparent: Record<string, Array<[number, number]>> };
function isTransparentFrame(line: string): boolean {
  if (NATIVE_FRAME.test(line)) return true;
  const bundle = (globalThis as { __stellaHostBundle?: HostBundleTransparent }).__stellaHostBundle;
  if (bundle && line.includes(bundle.file)) {
    const pos = BUNDLE_POS.exec(line);
    if (!pos) return false;
    const ranges = bundle.transparent[pos[1]!];
    if (!ranges) return false;
    const col = Number(pos[2]);
    for (let i = 0; i < ranges.length; i++) {
      const r = ranges[i]!;
      if (col >= r[0] && col <= r[1]) return true;
    }
    return false;
  }
  return TRANSPARENT_FRAME.test(line);
}
const holder: { stack?: string } = {};
const RETIRED_TIMEOUT_GRACE_MS = 5000;

const lookupGeneration = (id: number): Generation | null =>
  generations.get(id) ?? (isRetiredGenerationId(id) ? RETIRED_GENERATION : null);

type CallSite = { stack?: string };

function captureSite(fn: Function, into: CallSite = {}): CallSite {
  const limit = Error.stackTraceLimit;
  const prepare = (Error as { prepareStackTrace?: unknown }).prepareStackTrace;
  Error.stackTraceLimit = 8;
  (Error as { prepareStackTrace?: unknown }).prepareStackTrace = undefined;
  try {
    Error.captureStackTrace(into, fn);
  } finally {
    Error.stackTraceLimit = limit;
    (Error as { prepareStackTrace?: unknown }).prepareStackTrace = prepare;
  }
  return into;
}

function siteStack(site: CallSite): string {
  // Hermes and V8 record the frames at capture and format them on the first read of `stack`.
  const prepare = (Error as { prepareStackTrace?: unknown }).prepareStackTrace;
  (Error as { prepareStackTrace?: unknown }).prepareStackTrace = undefined;
  try {
    return site.stack ?? "";
  } finally {
    (Error as { prepareStackTrace?: unknown }).prepareStackTrace = prepare;
  }
}

function callerGeneration(fn: Function): Generation | null {
  if (generations.size === 0 && retiredIntervals.length === 0) return null;
  captureSite(fn, holder);
  const stack = siteStack(holder);
  holder.stack = undefined;
  return generationOfStack(stack);
}

function generationOfStack(stack: string): Generation | null {
  // V8 and Hermes put an "Error" line before the frames; JavaScriptCore's captureStackTrace starts at the first frame (fn@url:line:col).
  const firstEnd = stack.indexOf("\n");
  let at = STACK_FRAME.test(firstEnd < 0 ? stack : stack.slice(0, firstEnd)) ? 0 : firstEnd < 0 ? stack.length : firstEnd + 1;
  while (at < stack.length) {
    const end = stack.indexOf("\n", at);
    const line = stack.slice(at, end < 0 ? undefined : end);
    const owner = GENERATION_FRAME.exec(line);
    if (owner) return lookupGeneration(Number(owner[1]));
    const bundle = bundleOwners.size > 0 ? BUNDLE_FRAME.exec(line) : null;
    if (bundle) {
      const id = bundleOwners.get(bundle[1]!);
      return id === undefined ? null : lookupGeneration(id);
    }
    const inFile = fileLines.size > 0 ? FILE_FRAME.exec(line) : null;
    if (inFile) {
      const id = fileLines.get(inFile[1]!)?.at(-1)?.(Number(inFile[2]));
      return id === undefined ? null : lookupGeneration(id);
    }
    if (!isTransparentFrame(line)) return null;
    at = end < 0 ? stack.length : end + 1;
  }
  return null;
}

// Until a UI is first replaced no generation is retired, so a registration needs its owner only to be disposed with
// it later: the call site is recorded (frames only, no text) and resolved to its generation in idle batches, or all at
// once before a generation is replaced. Formatting and matching a stack per timer and listener is what made every
// registration costly on an interpreted VM, most of all while the first UI builds and takes the first key.
type PendingOwner = { site: CallSite | null; attach: ((generation: Generation) => void) | null };
const pendingOwners: PendingOwner[] = [];
let resolvingOwners = false;
const OWNER_RESOLVE_IDLE_MS = 2000;
const OWNER_RESOLVE_BATCH = 128;

const ownersLater = (): boolean => generations.size > 0 && retiredIntervals.length === 0;

function ownLater(fn: Function, attach: (generation: Generation) => void): Disposer {
  return ownSiteLater(captureSite(fn), attach);
}

function ownSiteLater(site: CallSite, attach: (generation: Generation) => void): Disposer {
  const entry: PendingOwner = { site, attach };
  pendingOwners.push(entry);
  if (!resolvingOwners) {
    resolvingOwners = true;
    unrefTimer(nativeSetTimeout(resolveOwnersBatch, OWNER_RESOLVE_IDLE_MS));
  }
  return () => {
    entry.site = null;
    entry.attach = null;
  };
}

function unrefTimer(timer: unknown) {
  (timer as { unref?: () => void } | null)?.unref?.();
}

function resolveOwner(entry: PendingOwner) {
  const { site, attach } = entry;
  entry.site = null;
  entry.attach = null;
  if (!site || !attach) return;
  const generation = generationOfStack(siteStack(site));
  if (generation && !generation.retired) attach(generation);
}

function resolveOwnersBatch() {
  const batch = pendingOwners.splice(0, OWNER_RESOLVE_BATCH);
  for (const entry of batch) resolveOwner(entry);
  if (pendingOwners.length > 0) unrefTimer(nativeSetTimeout(resolveOwnersBatch, 0));
  else resolvingOwners = false;
}

/** Associates a pre-built UI boot bundle (`?swapbundle=<build folder>`) with the generation evaluating it. */
export function mapBootBundle(tag: string, id: number) {
  // The same bundle evaluated again: what its earlier evaluation registered keeps the generation it had.
  const previous = bundleOwners.get(tag);
  if (previous !== undefined) resolveOwnersNow();
  bundleOwners.set(tag, id);
  if (previous !== undefined && generations.has(previous)) {
    own(generations.get(id)!, () => {
      if (bundleOwners.get(tag) === id && generations.has(previous)) bundleOwners.set(tag, previous);
    });
  }
}

/** Resolves every registration whose owner is still pending, before what its call site maps to changes. */
export function resolveOwnersNow() {
  while (pendingOwners.length > 0) {
    const batch = pendingOwners.splice(0, pendingOwners.length);
    for (const entry of batch) resolveOwner(entry);
  }
}

const own = (generation: Generation, dispose: Disposer): Disposer => {
  generation.disposers.add(dispose);
  return () => generation.disposers.delete(dispose);
};

const captureOf = (options?: boolean | EventListenerOptions) => (typeof options === "boolean" ? options : !!options?.capture);
const listenerBucketKey = (type: string, capture: boolean) => (capture ? `1:${type}` : `0:${type}`);

function sweepListeners(generation: Generation) {
  let kept = 0;
  for (const [key, list] of generation.listeners) {
    let write = 0;
    for (let i = 0; i < list.length; i++) {
      const record = list[i]!;
      if (record.listener.deref() && record.target.deref()) {
        list[write++] = record;
      } else {
        generation.disposers.delete(record.dispose);
      }
    }
    if (write === 0) generation.listeners.delete(key);
    else {
      list.length = write;
      kept += write;
    }
  }
  generation.listenerCount = kept;
  generation.sweepAt = Math.max(256, kept * 2);
}

let installed = false;

function install() {
  if (installed) return;
  installed = true;

  const proto = EventTarget.prototype;
  const addEventListener = proto.addEventListener;
  const removeEventListener = proto.removeEventListener;
  const recordListener = (generation: Generation, self: EventTarget, type: string, listener: EventListenerOrEventListenerObject, capture: boolean) => {
    const key = listenerBucketKey(type, capture);
    let bucket = generation.listeners.get(key);
    if (bucket) {
      for (let i = 0; i < bucket.length; i++) {
        const r = bucket[i]!;
        if (r.listener.deref() === listener && r.target.deref() === self) return;
      }
    } else {
      generation.listeners.set(key, (bucket = []));
    }
    const target = new WeakRef(self);
    const listenerRef = new WeakRef(listener as object);
    const dispose = () => {
      const t = target.deref();
      const l = listenerRef.deref();
      if (t && l) removeEventListener.call(t, type, l as EventListenerOrEventListenerObject, { capture });
    };
    generation.disposers.add(dispose);
    bucket.push({ target, listener: listenerRef, type, capture, dispose });
    generation.listenerCount++;
    if (generation.listenerCount > generation.sweepAt) sweepListeners(generation);
  };
  const unrecordListener = (generation: Generation, self: EventTarget, type: string, listener: EventListenerOrEventListenerObject, capture: boolean) => {
    const key = listenerBucketKey(type, capture);
    const bucket = generation.listeners.get(key);
    if (!bucket) return;
    for (let i = bucket.length - 1; i >= 0; i--) {
      const r = bucket[i]!;
      if (r.listener.deref() === listener && r.target.deref() === self) {
        generation.disposers.delete(r.dispose);
        bucket.splice(i, 1);
        generation.listenerCount--;
        if (bucket.length === 0) generation.listeners.delete(key);
        break;
      }
    }
  };
  // Owners resolved later see the adds and removes in the order they were made; they hold the target and listener
  // weakly meanwhile, as the records do.
  const listenerLater = (fn: Function, self: EventTarget, type: string, listener: EventListenerOrEventListenerObject, capture: boolean, record: typeof recordListener) => {
    const target = new WeakRef(self);
    const listenerRef = new WeakRef(listener as object);
    ownLater(fn, (generation) => {
      const t = target.deref();
      const l = listenerRef.deref();
      if (t && l) record(generation, t, type, l as EventListenerOrEventListenerObject, capture);
    });
  };
  const add = function (this: EventTarget, type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions) {
    if (listener && ownersLater()) {
      addEventListener.call(this, type, listener, options);
      listenerLater(add, this, type, listener, captureOf(options), recordListener);
      return;
    }
    const generation = listener ? callerGeneration(add) : null;
    if (generation?.retired) return;
    addEventListener.call(this, type, listener, options);
    if (!generation || !listener) return;
    recordListener(generation, this, type, listener, captureOf(options));
  };
  const remove = function (this: EventTarget, type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | EventListenerOptions) {
    removeEventListener.call(this, type, listener, options);
    if (!listener || generations.size === 0) return;
    if (ownersLater()) {
      listenerLater(remove, this, type, listener, captureOf(options), unrecordListener);
      return;
    }
    const generation = callerGeneration(remove);
    if (!generation || generation.retired) return;
    unrecordListener(generation, this, type, listener, captureOf(options));
  };
  proto.addEventListener = add;
  proto.removeEventListener = remove;

  const g = globalThis as unknown as EventTarget;
  const globalAdd = g.addEventListener;
  const globalRemove = g.removeEventListener;
  if (globalAdd !== proto.addEventListener) {
    const addGlobal = function (type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions) {
      if (listener && ownersLater()) {
        globalAdd.call(g, type, listener, options);
        ownLater(addGlobal, (generation) => { own(generation, () => globalRemove.call(g, type, listener, options)); });
        return;
      }
      const generation = listener ? callerGeneration(addGlobal) : null;
      if (generation?.retired) return;
      globalAdd.call(g, type, listener, options);
      if (generation && listener) own(generation, () => globalRemove.call(g, type, listener, options));
    };
    g.addEventListener = addGlobal;
  }

  const timers = globalThis as unknown as Record<string, (...args: any[]) => any>;
  const setTimeoutNative = nativeSetTimeout as unknown as (...args: any[]) => any;
  const setIntervalNative = nativeSetInterval as unknown as (...args: any[]) => any;
  const clearTimeoutNative = nativeClearTimeout as unknown as (...args: any[]) => any;
  const clearIntervalNative = nativeClearInterval as unknown as (...args: any[]) => any;
  // On the timer object itself, not in a WeakMap: a WeakMap value reaches the UI's callback, and
  // JSC kept the replaced generations of a timer's key alive through it.
  const FORGET = Symbol("ui-scope.forget");
  const timerKey = (timer: unknown) => (typeof timer === "object" && timer !== null ? (timer as { [FORGET]?: Disposer }) : null);

  const scopedSetTimeout = function (this: unknown, callback: unknown, ...rest: unknown[]) {
    if (typeof callback !== "function") return setTimeoutNative.call(this, callback, ...rest);
    const later = ownersLater();
    const generation = later ? null : callerGeneration(scopedSetTimeout);
    if (!later && !generation) return setTimeoutNative.call(this, callback, ...rest);
    if (generation?.retired) return INERT_TIMER;
    let forget: Disposer = () => {};
    const due = performance.now() + (Number(rest[0]) || 0);
    const timer = setTimeoutNative.call(this, function (this: unknown, ...args: unknown[]) {
      forget();
      return (callback as Function).apply(this, args);
    }, ...rest);
    const attach = (owner: Generation) => {
      forget = own(owner, () => {
        clearTimeoutNative(timer);
        if (due - performance.now() <= RETIRED_TIMEOUT_GRACE_MS) owner.due.push({ at: due, run: () => (callback as Function)(...rest.slice(1)) });
      });
    };
    if (generation) attach(generation);
    else forget = ownLater(scopedSetTimeout, attach);
    const key = timerKey(timer);
    if (key) key[FORGET] = () => forget();
    return timer;
  };
  const scopedSetInterval = function (this: unknown, callback: unknown, ...rest: unknown[]) {
    if (typeof callback !== "function") return setIntervalNative.call(this, callback, ...rest);
    const later = ownersLater();
    const generation = later ? null : callerGeneration(scopedSetInterval);
    if (!later && !generation) return setIntervalNative.call(this, callback, ...rest);
    if (generation?.retired) return INERT_TIMER;
    const timer = setIntervalNative.call(this, callback, ...rest);
    const key = timerKey(timer);
    let forget: Disposer = () => {};
    const attach = (owner: Generation) => { forget = own(owner, () => clearIntervalNative(timer)); };
    if (generation) attach(generation);
    else forget = ownLater(scopedSetInterval, attach);
    if (key) key[FORGET] = () => forget();
    return timer;
  };
  const clearScoped = (clear: (timer: unknown) => void) => function (this: unknown, timer: unknown) {
    const key = timerKey(timer);
    if (key) {
      key[FORGET]?.();
      key[FORGET] = undefined;
    }
    return clear.call(this, timer);
  };
  timers.setTimeout = Object.assign(scopedSetTimeout, setTimeoutNative);
  timers.setInterval = Object.assign(scopedSetInterval, setIntervalNative);
  timers.clearTimeout = clearScoped(clearTimeoutNative);
  timers.clearInterval = clearScoped(clearIntervalNative);
}

export function scopeDisposerMethod(proto: object, method: string) {
  const target = proto as Record<string, (...args: unknown[]) => unknown>;
  const original = target[method]!;
  const scoped = function (this: unknown, ...args: unknown[]) {
    const later = ownersLater();
    const generation = later ? null : callerGeneration(scoped);
    const site = later ? captureSite(scoped) : null;
    const off = original.apply(this, args);
    if ((!later && !generation) || typeof off !== "function") return off;
    if (generation?.retired) {
      (off as Disposer)();
      return off;
    }
    let forget: Disposer = () => {};
    const attach = (owner: Generation) => { forget = own(owner, off as Disposer); };
    if (generation) attach(generation);
    else forget = ownSiteLater(site!, attach);
    return function (this: unknown, ...offArgs: unknown[]) {
      forget();
      return (off as Function).apply(this, offArgs);
    };
  };
  target[method] = scoped;
}

const SUBSCRIBE = /^on[A-Z]/;
const scopedSurfaces = new WeakSet<object>();

export function scopeSubscriptions<T extends object>(surface: T): T {
  const visit = (target: object, depth: number) => {
    if (depth > 4 || scopedSurfaces.has(target)) return;
    scopedSurfaces.add(target);
    for (const key of Object.keys(target)) {
      const descriptor = Object.getOwnPropertyDescriptor(target, key);
      if (!descriptor || !("value" in descriptor) || !(descriptor.writable || descriptor.configurable)) continue;
      const value = descriptor.value as unknown;
      if (typeof value === "function") {
        if (SUBSCRIBE.test(key)) scopeDisposerMethod(target, key);
      } else if (value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
        visit(value, depth + 1);
      }
    }
  };
  visit(surface, 0);
  return surface;
}

export function scopeCallbackScheduler(host: Record<string, any>, schedule: string, cancel: string) {
  const original = host[schedule] as (callback: (...args: any[]) => unknown, ...rest: unknown[]) => unknown;
  const cancelOriginal = host[cancel] as (handle: unknown) => void;
  const forgets = new Map<unknown, Disposer>();
  const scoped = function (this: unknown, callback: (...args: any[]) => unknown, ...rest: unknown[]) {
    if (typeof callback !== "function") return original.call(this, callback, ...rest);
    const later = ownersLater();
    const generation = later ? null : callerGeneration(scoped);
    if (!later && !generation) return original.call(this, callback, ...rest);
    if (generation?.retired) return 0;
    let handle: unknown;
    let forget: Disposer = () => {};
    const attach = (owner: Generation) => {
      forget = own(owner, () => {
        forgets.delete(handle);
        cancelOriginal.call(host, handle);
      });
    };
    if (generation) attach(generation);
    else forget = ownLater(scoped, attach);
    handle = original.call(this, function (this: unknown, ...args: unknown[]) {
      forget();
      forgets.delete(handle);
      return callback.apply(this, args);
    }, ...rest);
    forgets.set(handle, () => forget());
    return handle;
  };
  host[schedule] = scoped;
  host[cancel] = function (this: unknown, handle: unknown) {
    forgets.get(handle)?.();
    forgets.delete(handle);
    return cancelOriginal.call(this, handle);
  };
}

function disposerOf(value: unknown): Disposer | null {
  if (typeof value === "function") return value as Disposer;
  const dispose = value !== null && typeof value === "object" ? (value as { [Symbol.dispose]?: unknown })[Symbol.dispose] : undefined;
  return typeof dispose === "function" ? () => dispose.call(value) : null;
}

function adopt(generation: Generation, value: unknown): unknown {
  const dispose = disposerOf(value);
  if (!dispose) return value;
  if (generation.retired) {
    try { dispose(); } catch {}
    return value;
  }
  const forget = own(generation, dispose);
  if (typeof value !== "function") return value;
  return Object.assign(function (this: unknown, ...args: unknown[]) {
    forget();
    return (value as Function).apply(this, args);
  }, value);
}

function relay(generation: Generation, source: PromiseLike<unknown>): Promise<unknown> {
  let link: { resolve(value: unknown): void; reject(error: unknown): void } | null = null;
  const settled = new Promise((resolve, reject) => { link = { resolve, reject }; });
  const cut = own(generation, () => { link = null; });
  source.then(
    (value) => {
      cut();
      const to = link;
      link = null;
      const adopted = adopt(generation, value);
      to?.resolve(adopted);
    },
    (error) => {
      cut();
      const to = link;
      link = null;
      to?.reject(error);
    },
  );
  return settled;
}

const retiredCallback = () => undefined;

function handOver(generation: Generation, fn: Function): Function {
  const handed = generation.handed;
  if (!handed) return retiredCallback;
  let standIn = handed.standIns.get(fn);
  if (standIn) return standIn;
  standIn = function (this: unknown, ...args: unknown[]) {
    return generation.handed?.targets.get(standIn!)?.apply(this, args);
  };
  handed.standIns.set(fn, standIn);
  handed.targets.set(standIn, fn);
  return standIn;
}

const scopedCalls = new WeakSet<Function>();

function scopeCall(original: Function): Function {
  if (scopedCalls.has(original)) return original;
  const scoped = function (this: unknown, ...args: unknown[]) {
    const generation = callerGeneration(scoped);
    if (generation) {
      for (let i = 0; i < args.length; i++) {
        if (typeof args[i] === "function") args[i] = handOver(generation, args[i] as Function);
      }
    }
    const result = original.apply(this, args);
    if (!generation) return result;
    if (result !== null && (typeof result === "object" || typeof result === "function") && typeof (result as PromiseLike<unknown>).then === "function") {
      return relay(generation, result as PromiseLike<unknown>);
    }
    return adopt(generation, result);
  };
  Object.defineProperty(scoped, "name", { value: original.name });
  scopedCalls.add(scoped);
  return scoped;
}

export function scopeUiFacing<T extends object>(surface: T, skip: readonly string[] = []): T {
  const visit = (target: object, seen: WeakSet<object>) => {
    if (seen.has(target)) return;
    seen.add(target);
    for (const key of Object.getOwnPropertyNames(target)) {
      if (key === "constructor" || skip.includes(key)) continue;
      const descriptor = Object.getOwnPropertyDescriptor(target, key);
      if (!descriptor || !("value" in descriptor)) continue;
      const value = descriptor.value as unknown;
      if (typeof value === "function") {
        if (descriptor.writable || descriptor.configurable) Object.defineProperty(target, key, { ...descriptor, value: scopeCall(value) });
      } else if (value !== null && typeof value === "object" && Object.prototype.toString.call(value) === "[object Object]") {
        const proto = Object.getPrototypeOf(value);
        if (proto === Object.prototype || proto === null) visit(value, seen);
        else for (let p = proto; p && p !== Object.prototype; p = Object.getPrototypeOf(p)) visit(p, seen);
      }
    }
  };
  visit(surface, new WeakSet());
  return surface;
}

export function ownByCaller(fn: Function, close: Disposer): "live" | "host" | "retired" {
  const generation = callerGeneration(fn);
  if (!generation) return "host";
  if (generation.retired) return "retired";
  own(generation, close);
  return "live";
}

export type UiScope = { dispose(): void };

export function mapFileLines(url: string, owner: FileOwner): Disposer {
  // Two copies of a boot file can have the same embedded source URL during a swap.
  const owners = fileLines.get(url) ?? [];
  if (owners.length) resolveOwnersNow();
  owners.push(owner);
  fileLines.set(url, owners);
  return () => {
    resolveOwnersNow();
    const at = owners.indexOf(owner);
    if (at !== -1) owners.splice(at, 1);
    if (!owners.length) fileLines.delete(url);
  };
}

// Prebuilt UI bytecode and the retained host call the same global path helpers, including from deferred
// imports. Resolve from the calling UI generation, never by changing the app root for the whole process.
let pathsInstalled = false;
function installUiPaths() {
  if (pathsInstalled) return;
  pathsInstalled = true;
  type Resolver = (relative: string) => string;
  const global = globalThis as { __stellaAppPath?: Resolver; __stellaAppUrl?: Resolver };
  const hostPath = global.__stellaAppPath, hostUrl = global.__stellaAppUrl;
  if (hostPath) global.__stellaAppPath = function appPath(relative) {
    const root = callerGeneration(appPath)?.root;
    return root ? join(root, relative) : hostPath(relative);
  };
  if (hostUrl) global.__stellaAppUrl = function appUrl(relative) {
    const root = callerGeneration(appUrl)?.root;
    return root ? pathToFileURL(join(root, relative)).href : hostUrl(relative);
  };
}

export function evaluateInScope<T>(id: number, evaluate: () => T, root?: string): { value: T; scope: UiScope } {
  install();
  if (root) installUiPaths();
  const generation: Generation = { id, root, retired: false, disposers: new Set(), due: [], listeners: new Map(), listenerCount: 0, sweepAt: 256, handed: { standIns: new WeakMap(), targets: new WeakMap() } };
  generations.set(id, generation);
  const scope: UiScope = {
    dispose() {
      if (generation.retired) return;
      resolveOwnersNow();
      generation.retired = true;
      generation.handed = null;
      const disposers = [...generation.disposers];
      generation.disposers.clear();
      generation.listeners.clear();
      generation.listenerCount = 0;
      for (const dispose of disposers) {
        try { dispose(); } catch {}
      }
      const due = generation.due.splice(0).sort((a, b) => a.at - b.at);
      for (const timeout of due) {
        try { timeout.run(); } catch (error) { console.error("[ui] a replaced UI's timeout failed:", error); }
      }
      generations.delete(id);
      recordRetiredGenerationId(id);
    },
  };
  try {
    return { value: evaluate(), scope };
  } catch (error) {
    scope.dispose();
    throw error;
  }
}
