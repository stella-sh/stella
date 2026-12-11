import { stellaAsync } from "./misc";

type Gen = Generator<unknown, unknown, unknown>;
class OverloadYield { constructor(readonly v: unknown, readonly k: 0 | 1) {} }

function asyncToGenerator(fn: (...args: unknown[]) => Gen) {
  return function (this: unknown, ...args: unknown[]) { return stellaAsync(fn.apply(this, args)); };
}

function asyncIterator(iterable: any) {
  const asyncMethod = iterable?.[Symbol.asyncIterator];
  if (asyncMethod != null) return asyncMethod.call(iterable);
  const syncMethod = iterable?.[Symbol.iterator];
  if (syncMethod == null) throw new TypeError("Object is not async iterable");
  const it = syncMethod.call(iterable);
  const lift = (r: IteratorResult<unknown>) => Promise.resolve(r.value).then((value) => ({ value, done: r.done }));
  return {
    next: (v?: unknown) => lift(it.next(v)),
    return: (v?: unknown) => (it.return ? lift(it.return(v)) : Promise.resolve({ value: v, done: true })),
    throw: (e?: unknown) => (it.throw ? lift(it.throw(e)) : Promise.reject(e)),
    [Symbol.asyncIterator]() { return this; },
  };
}

function awaitAsyncGenerator(value: unknown) { return new OverloadYield(value, 0); }

class AsyncGenerator {
  private queue: Array<{ key: "next" | "throw" | "return"; arg: unknown; resolve: (r: IteratorResult<unknown>) => void; reject: (e: unknown) => void }> = [];
  private running = false;
  constructor(private readonly gen: Gen) {}
  private resume(key: "next" | "throw" | "return", arg: unknown) {
    this.running = true;
    let result: IteratorResult<unknown>;
    try { result = this.gen[key](arg as never); } catch (e) { return this.settle("throw", e); }
    const value = result.value;
    if (value instanceof OverloadYield) {
      Promise.resolve(value.v).then((v) => {
        if (value.k === 1) { if (result.done) this.settle("return", v); else this.resume("next", v); return; }
        this.resume(result.done ? "return" : "next", v);
      }, (e) => this.resume("throw", e));
      return;
    }
    if (result.done) return this.settle("return", value);
    Promise.resolve(value).then((v) => this.settle("normal", v), (e) => this.resume("throw", e));
  }
  private settle(type: "normal" | "return" | "throw", value: unknown) {
    const head = this.queue.shift()!;
    if (type === "throw") head.reject(value); else head.resolve({ value, done: type === "return" });
    this.running = false;
    const next = this.queue[0];
    if (next) this.resume(next.key, next.arg);
  }
  private send(key: "next" | "throw" | "return", arg: unknown) {
    return new Promise<IteratorResult<unknown>>((resolve, reject) => {
      this.queue.push({ key, arg, resolve, reject });
      if (!this.running) this.resume(key, arg);
    });
  }
  next(arg?: unknown) { return this.send("next", arg); }
  throw(arg?: unknown) { return this.send("throw", arg); }
  return(arg?: unknown) { return this.send("return", arg); }
  [Symbol.asyncIterator]() { return this; }
}
function wrapAsyncGenerator(fn: (...args: unknown[]) => Gen) {
  return function (this: unknown, ...args: unknown[]) { return new AsyncGenerator(fn.apply(this, args)); };
}

function asyncGeneratorDelegate(inner: any) {
  let waiting = false;
  const pump = (key: "next" | "throw" | "return") => (value: unknown) => {
    if (waiting) { waiting = false; return value; }
    waiting = true;
    return { done: false, value: new OverloadYield(inner[key](value), 1) };
  };
  return {
    [Symbol.iterator]() { return this; },
    next: pump("next"),
    throw: typeof inner.throw === "function" ? pump("throw") : (e: unknown) => { throw e; },
    return: typeof inner.return === "function" ? pump("return") : undefined,
  };
}

/** The helpers T2c's `target: hermes` lowering calls through the global `babelHelpers`. */
export const babelHelpers = { asyncToGenerator, asyncIterator, awaitAsyncGenerator, wrapAsyncGenerator, asyncGeneratorDelegate, OverloadYield };

let dynamicImport: ((specifier: string) => unknown) | null = null;
/** Lets the module loader own non-literal `import(x)`; until then builtins resolve and anything else rejects. */
export function setDynamicImport(resolve: (specifier: string) => unknown) { dynamicImport = resolve; }
export function stellaImport(builtins: Record<string, unknown>) {
  return (specifier: unknown) => new Promise((resolve) => {
    const id = String(specifier);
    if (dynamicImport) return resolve(dynamicImport(id));
    const m = builtins[id] ?? builtins[`node:${id}`];
    if (m === undefined) throw Object.assign(new Error(`Cannot find module '${id}'`), { code: "ERR_MODULE_NOT_FOUND" });
    resolve(m);
  });
}