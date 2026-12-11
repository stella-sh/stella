type Listener = (...args: any[]) => unknown;
type Entry = { fn: Listener; once: boolean };

const kCapture = Symbol("kCapture");
export const errorMonitor = Symbol("events.errorMonitor");
let defaultMaxListeners = 10;

export class EventEmitter {
  static get defaultMaxListeners() { return defaultMaxListeners; }
  static set defaultMaxListeners(n: number) { defaultMaxListeners = n; }
  static readonly errorMonitor = errorMonitor;
  static readonly captureRejections = false;
  /** @internal */ _events: Map<string | symbol, Entry[]> | undefined;
  /** @internal */ _max: number | undefined;
  /** @internal */ [kCapture] = false;
  /** @internal */ private _map() { return (this._events ??= new Map()); }
  protected _add(name: string | symbol, fn: Listener, once: boolean, prepend: boolean) {
    if (typeof fn !== "function") throw new TypeError(`The "listener" argument must be of type function`);
    const map = this._map();
    if (map.has("newListener") && name !== "newListener") this.emit("newListener", name, fn);
    const list = map.get(name);
    const entry = { fn, once };
    if (!list) map.set(name, [entry]);
    else if (prepend) list.unshift(entry);
    else list.push(entry);
    return this;
  }
  on(name: string | symbol, fn: Listener) { return this._add(name, fn, false, false); }
  addListener(name: string | symbol, fn: Listener) { return this._add(name, fn, false, false); }
  prependListener(name: string | symbol, fn: Listener) { return this._add(name, fn, false, true); }
  once(name: string | symbol, fn: Listener) { return this._add(name, fn, true, false); }
  prependOnceListener(name: string | symbol, fn: Listener) { return this._add(name, fn, true, true); }
  off(name: string | symbol, fn: Listener) {
    const list = this._events?.get(name);
    if (!list) return this;
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i]!.fn === fn || (list[i]!.fn as { listener?: Listener }).listener === fn) {
        list.splice(i, 1);
        if (!list.length) this._events!.delete(name);
        if (this._events!.has("removeListener")) this.emit("removeListener", name, fn);
        break;
      }
    }
    return this;
  }
  removeListener(name: string | symbol, fn: Listener) { return this.off(name, fn); }
  removeAllListeners(name?: string | symbol) {
    if (name === undefined) this._events?.clear(); else this._events?.delete(name);
    return this;
  }
  emit(name: string | symbol, ...args: unknown[]): boolean {
    if (name === "error") {
      this._events?.get(errorMonitor)?.slice().forEach((e) => e.fn.apply(this, args));
      if (!this._events?.get("error")?.length) {
        const err = args[0];
        throw err instanceof Error ? err : new Error(`Unhandled error. (${String(err)})`);
      }
    }
    const list = this._events?.get(name);
    if (!list?.length) return false;
    for (const entry of list.slice()) {
      if (entry.once) this.off(name, entry.fn);
      entry.fn.apply(this, args);
    }
    return true;
  }
  listenerCount(name: string | symbol) { return this._events?.get(name)?.length ?? 0; }
  listeners(name: string | symbol) { return (this._events?.get(name) ?? []).map((e) => e.fn); }
  rawListeners(name: string | symbol) { return this.listeners(name); }
  eventNames() { return [...(this._events?.keys() ?? [])]; }
  setMaxListeners(n: number) { this._max = n; return this; }
  getMaxListeners() { return this._max ?? defaultMaxListeners; }
}

export function once(emitter: EventEmitter | EventTarget, name: string, options?: { signal?: AbortSignal }): Promise<unknown[]> {
  return new Promise((resolve, reject) => {
    if ("addEventListener" in emitter && !(emitter instanceof EventEmitter)) {
      emitter.addEventListener(name, (event) => resolve([event]), { once: true });
      return;
    }
    const em = emitter as EventEmitter;
    const onError = (error: unknown) => { em.off(name, onEvent); reject(error); };
    const onEvent = (...args: unknown[]) => { if (name !== "error") em.off("error", onError); resolve(args); };
    em.once(name, onEvent);
    if (name !== "error") em.once("error", onError);
    options?.signal?.addEventListener("abort", () => { em.off(name, onEvent); em.off("error", onError); reject(options.signal!.reason); }, { once: true });
  });
}
export const setMaxListeners = (_n: number, ..._targets: unknown[]) => {};
export const getEventListeners = (emitter: EventEmitter, name: string) => emitter.listeners(name);
export default Object.assign(EventEmitter, { EventEmitter, once, errorMonitor, setMaxListeners, getEventListeners });