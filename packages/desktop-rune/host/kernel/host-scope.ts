// Lexical + AsyncLocalStorage resource scoping for reloadable host+main generations (Kernel anchor).
// Every timer, process listener, Kernel EventEmitter listener, engine event subscription, fs.watch,
// browser scheme, and non-kernel server created by host generation N belongs to its HostGenerationScope
// and is cleanly torn down when generation N is replaced, allowing JSC to garbage-collect all old code.

import { AsyncLocalStorage } from "node:async_hooks";
import type { EventEmitter } from "node:events";
import * as nodeFs from "node:fs";
import * as nodeHttp from "node:http";
import * as nodeNet from "node:net";

type Disposer = () => void;

// Runtime patches land on a builtin's default export (installFdSockets replaces `net.Socket` there so
// the launcher's fd-3 channel works under Bun), not on its frozen module namespace. The scoped
// facades read through to that live object, and answer `default` with themselves, so code in a
// host generation sees the same patched module, with tracking, however it imports it.
const liveBuiltin = <M extends object>(namespace: M): M =>
  ((namespace as { default?: M }).default ?? namespace) as M;

// Captured at module load before ui-scope patches globalThis timers (zero stack-walk overhead).
const nativeSetTimeout = globalThis.setTimeout;
const nativeClearTimeout = globalThis.clearTimeout;
const nativeSetInterval = globalThis.setInterval;
const nativeClearInterval = globalThis.clearInterval;

export const KERNEL_SCOPE_SENTINEL = Symbol("stella.kernelScope");

const scopeStorage = new AsyncLocalStorage<HostGenerationScope | typeof KERNEL_SCOPE_SENTINEL | null>();

export const rawHostScopeStore = (): HostGenerationScope | typeof KERNEL_SCOPE_SENTINEL | null | undefined =>
  scopeStorage.getStore();

export const currentHostScope = (): HostGenerationScope | null => {
  const s = scopeStorage.getStore();
  return s && s !== KERNEL_SCOPE_SENTINEL ? s : null;
};

export function runInHostScope<T>(scope: HostGenerationScope | null, fn: () => T): T {
  return scopeStorage.run(scope ?? KERNEL_SCOPE_SENTINEL, fn);
}

/** Runs permanent Kernel-internal setup so listeners it registers are never owned by a host generation. */
export function runAsKernel<T>(fn: () => T): T {
  return scopeStorage.run(KERNEL_SCOPE_SENTINEL, fn);
}

// ------------------------------------------------------------------ GC tracking

const aliveGens = new Set<number>();
const activeScopes = new Map<number, HostGenerationScope>();
const genRegistry = new FinalizationRegistry<number>((id) => {
  aliveGens.delete(id);
});

export function trackHostGeneration(id: number, sentinel: object): void {
  aliveGens.add(id);
  genRegistry.register(sentinel, id);
}

/** Host generations not yet garbage collected (after a settled swap, only the live generation remains). */
export function liveHostGenerations(): number[] {
  return [...aliveGens].sort((a, b) => a - b);
}

export type HostScopeCounts = {
  id: number;
  disposed: boolean;
  timeouts: number;
  intervals: number;
  processListeners: number;
  emitterListeners: number;
  fsWatchers: number;
  servers: number;
  customDisposers: number;
};

export function hostScopeDiagnostics(): HostScopeCounts[] {
  return [...activeScopes.values()].map((s) => s.counts());
}

// ------------------------------------------------------------------ Kernel EventEmitter instrumentation

const PATCHED = Symbol("stella.hostScopePatched");
const ONCE_WRAP = Symbol("stella.onceOriginal");

type EmitterListenerFn = (...args: any[]) => any;

function wrapEmitter(emitter: EventEmitter, kind: "emitter" | "process", fixedScope?: HostGenerationScope): void {
  const rec = emitter as unknown as Record<PropertyKey, unknown>;
  if (rec[PATCHED]) return;
  rec[PATCHED] = true;

  const origOn = emitter.on.bind(emitter);
  const origAddListener = emitter.addListener.bind(emitter);
  const origPrepend = emitter.prependListener.bind(emitter);
  const origOnce = emitter.once.bind(emitter);
  const origPrependOnce = emitter.prependOnceListener.bind(emitter);
  const origRemove = emitter.removeListener.bind(emitter);
  const origOff = emitter.off.bind(emitter);

  // Maps (scope -> event -> originalFn -> wrappedFn[]) so removeListener/off still matches by identity.
  const wrappedByScope = new WeakMap<HostGenerationScope, Map<string | symbol, Map<Function, Array<{ wrapped: EmitterListenerFn; untrack: Disposer }>>>>();

  const listFor = (scope: HostGenerationScope, event: string | symbol, fn: Function) => {
    let byEvent = wrappedByScope.get(scope);
    if (!byEvent) wrappedByScope.set(scope, (byEvent = new Map()));
    let byFn = byEvent.get(event);
    if (!byFn) byEvent.set(event, (byFn = new Map()));
    let list = byFn.get(fn);
    if (!list) byFn.set(fn, (list = []));
    return { byFn, list };
  };

  let inWrapper = false;
  const register = (
    method: "add" | "prepend" | "once" | "prependOnce",
    event: string | symbol,
    listener: EmitterListenerFn,
  ): EventEmitter => {
    if (inWrapper) {
      if (method === "prepend") return origPrepend(event, listener);
      if (method === "once") return origOnce(event, listener);
      if (method === "prependOnce") return origPrependOnce(event, listener);
      return origAddListener(event, listener);
    }
    const scope = fixedScope ?? currentHostScope();
    if (!scope) {
      inWrapper = true;
      try {
        if (method === "prepend") return origPrepend(event, listener);
        if (method === "once") return origOnce(event, listener);
        if (method === "prependOnce") return origPrependOnce(event, listener);
        return origAddListener(event, listener);
      } finally {
        inWrapper = false;
      }
    }
    if (scope.disposed) return emitter;

    const isOnce = method === "once" || method === "prependOnce";
    const emitterRef = new WeakRef(emitter);
    let untrack: Disposer = () => {};
    let removed = false;

    const wrapped: EmitterListenerFn = function (this: unknown, ...args: unknown[]) {
      if (scope.disposed) {
        if (!removed) {
          removed = true;
          untrack();
          const target = emitterRef.deref();
          if (target) {
            inWrapper = true;
            try { origRemove(event, wrapped); } finally { inWrapper = false; }
          }
        }
        return;
      }
      if (isOnce && !removed) {
        removed = true;
        untrack();
      }
      return runInHostScope(scope, () => listener.apply(this, args));
    };
    (wrapped as unknown as Record<PropertyKey, unknown>)[ONCE_WRAP] = listener;

    const { byFn, list } = listFor(scope, event, listener);
    const entry = { wrapped, untrack: () => {} };
    list.push(entry);

    const dispose = () => {
      if (removed) return;
      removed = true;
      const idx = list.indexOf(entry);
      if (idx >= 0) list.splice(idx, 1);
      if (list.length === 0) byFn.delete(listener);
      const target = emitterRef.deref();
      if (target) {
        inWrapper = true;
        try { origRemove(event, wrapped); } finally { inWrapper = false; }
      }
    };
    untrack = scope.track(kind === "process" ? "processListeners" : "emitterListeners", dispose);
    entry.untrack = () => {
      const idx = list.indexOf(entry);
      if (idx >= 0) list.splice(idx, 1);
      if (list.length === 0) byFn.delete(listener);
      untrack();
    };

    inWrapper = true;
    try {
      if (method === "prepend") return origPrepend(event, wrapped);
      if (method === "once") return origOnce(event, wrapped);
      if (method === "prependOnce") return origPrependOnce(event, wrapped);
      return origAddListener(event, wrapped);
    } finally {
      inWrapper = false;
    }
  };

  const remove = (event: string | symbol, listener: EmitterListenerFn, useOff: boolean): EventEmitter => {
    if (inWrapper) return useOff ? origOff(event, listener) : origRemove(event, listener);
    const scope = fixedScope ?? currentHostScope();
    if (scope) {
      const byFn = wrappedByScope.get(scope)?.get(event);
      const list = byFn?.get(listener);
      if (list && list.length > 0) {
        const entry = list.pop()!;
        if (list.length === 0) byFn!.delete(listener);
        entry.untrack();
        inWrapper = true;
        try {
          return useOff ? origOff(event, entry.wrapped) : origRemove(event, entry.wrapped);
        } finally {
          inWrapper = false;
        }
      }
    }
    inWrapper = true;
    try {
      return useOff ? origOff(event, listener) : origRemove(event, listener);
    } finally {
      inWrapper = false;
    }
  };

  emitter.on = ((event: string | symbol, listener: EmitterListenerFn) => register("add", event, listener)) as typeof emitter.on;
  emitter.addListener = ((event: string | symbol, listener: EmitterListenerFn) => register("add", event, listener)) as typeof emitter.addListener;
  emitter.prependListener = ((event: string | symbol, listener: EmitterListenerFn) => register("prepend", event, listener)) as typeof emitter.prependListener;
  emitter.once = ((event: string | symbol, listener: EmitterListenerFn) => register("once", event, listener)) as typeof emitter.once;
  emitter.prependOnceListener = ((event: string | symbol, listener: EmitterListenerFn) => register("prependOnce", event, listener)) as typeof emitter.prependOnceListener;
  emitter.removeListener = ((event: string | symbol, listener: EmitterListenerFn) => remove(event, listener, false)) as typeof emitter.removeListener;
  emitter.off = ((event: string | symbol, listener: EmitterListenerFn) => remove(event, listener, true)) as typeof emitter.off;
  void origOn;
}

/** Instruments a Kernel-lifetime EventEmitter (app, BrowserWindow, WebContents, Session, screen, nativeTheme, powerMonitor, hostDialogs)
 *  so listeners added while a HostGenerationScope is active are automatically removed when that generation is disposed. */
export function attachHostScopeToEmitter(emitter: EventEmitter): void {
  wrapEmitter(emitter, "emitter");
}

// ------------------------------------------------------------------ HostGenerationScope

type BucketName = "timeouts" | "intervals" | "processListeners" | "emitterListeners" | "fsWatchers" | "servers" | "customDisposers";

const inertTimer = () => {
  const handle = {
    ref() { return handle; },
    unref() { return handle; },
    refresh() { return handle; },
    hasRef() { return false; },
    [Symbol.toPrimitive]() { return 0; },
  };
  return handle as unknown as ReturnType<typeof setTimeout>;
};

export class HostGenerationScope {
  readonly id: number;
  private _disposed = false;
  private readonly buckets: Record<BucketName, Set<Disposer>> = {
    timeouts: new Set(),
    intervals: new Set(),
    processListeners: new Set(),
    emitterListeners: new Set(),
    fsWatchers: new Set(),
    servers: new Set(),
    customDisposers: new Set(),
  };
  private readonly timerUntracks = new WeakMap<object, Disposer>();
  private readonly numericTimerUntracks = new Map<number, Disposer>();

  readonly setTimeout: typeof globalThis.setTimeout;
  readonly clearTimeout: typeof globalThis.clearTimeout;
  readonly setInterval: typeof globalThis.setInterval;
  readonly clearInterval: typeof globalThis.clearInterval;
  readonly scopedProcess: NodeJS.Process;

  constructor(id: number) {
    this.id = id;
    activeScopes.set(id, this);

    const scope = this;

    const sTimeout = function (this: unknown, callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) {
      if (scope._disposed) return inertTimer();
      let untrack: Disposer = () => {};
      const handle = nativeSetTimeout(() => {
        untrack();
        if (scope._disposed) return;
        runInHostScope(scope, () => {
          if (typeof callback === "function") callback(...args);
        });
      }, delay);
      untrack = scope.track("timeouts", () => nativeClearTimeout(handle));
      if (typeof handle === "object" && handle !== null) scope.timerUntracks.set(handle, untrack);
      else if (typeof handle === "number") scope.numericTimerUntracks.set(handle, untrack);
      return handle;
    };
    this.setTimeout = Object.assign(sTimeout, nativeSetTimeout) as unknown as typeof globalThis.setTimeout;

    this.clearTimeout = ((handle?: ReturnType<typeof setTimeout>) => {
      if (handle !== undefined && handle !== null) {
        if (typeof handle === "object") {
          scope.timerUntracks.get(handle)?.();
          scope.timerUntracks.delete(handle);
        } else if (typeof handle === "number") {
          scope.numericTimerUntracks.get(handle)?.();
          scope.numericTimerUntracks.delete(handle);
        }
      }
      nativeClearTimeout(handle);
    }) as typeof globalThis.clearTimeout;

    const sInterval = function (this: unknown, callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) {
      if (scope._disposed) return inertTimer();
      const handle = nativeSetInterval(() => {
        if (scope._disposed) {
          nativeClearInterval(handle);
          return;
        }
        runInHostScope(scope, () => {
          if (typeof callback === "function") callback(...args);
        });
      }, delay);
      const untrack = scope.track("intervals", () => nativeClearInterval(handle));
      if (typeof handle === "object" && handle !== null) scope.timerUntracks.set(handle, untrack);
      else if (typeof handle === "number") scope.numericTimerUntracks.set(handle, untrack);
      return handle;
    };
    this.setInterval = Object.assign(sInterval, nativeSetInterval) as unknown as typeof globalThis.setInterval;

    this.clearInterval = ((handle?: ReturnType<typeof setInterval>) => {
      if (handle !== undefined && handle !== null) {
        if (typeof handle === "object") {
          scope.timerUntracks.get(handle)?.();
          scope.timerUntracks.delete(handle);
        } else if (typeof handle === "number") {
          scope.numericTimerUntracks.get(handle)?.();
          scope.numericTimerUntracks.delete(handle);
        }
      }
      nativeClearInterval(handle);
    }) as typeof globalThis.clearInterval;

    this.scopedProcess = this.createScopedProcess();
  }

  get disposed(): boolean {
    return this._disposed;
  }

  /** Tracks a disposer in a named bucket; returns an untrack function that forgets it without running it. */
  track(bucket: BucketName, dispose: Disposer): Disposer {
    if (this._disposed) {
      try { dispose(); } catch {}
      return () => {};
    }
    const set = this.buckets[bucket];
    set.add(dispose);
    return () => {
      set.delete(dispose);
    };
  }

  /** Convenience for custom resource disposers registered by reloadable code or kernel wrappers. */
  onDispose(dispose: Disposer): Disposer {
    return this.track("customDisposers", dispose);
  }

  /** Wraps an EventEmitter (like process, process.stdout, process.stderr) in a lexical proxy scoped to THIS generation. */
  private wrapEmitterProxy<T extends EventEmitter>(target: T, bucket: "processListeners" | "emitterListeners"): T {
    const scope = this;
    const map = new Map<string | symbol, Map<Function, Array<{ wrapped: EmitterListenerFn; untrack: Disposer }>>>();

    const add = (method: "on" | "addListener" | "once" | "prependListener" | "prependOnceListener") =>
      (event: string | symbol, listener: EmitterListenerFn) => {
        if (scope._disposed) return proxy;
        const isOnce = method === "once" || method === "prependOnceListener";
        let removed = false;
        let untrack: Disposer = () => {};
        const wrapped: EmitterListenerFn = function (this: unknown, ...args: unknown[]) {
          if (scope._disposed) {
            if (!removed) {
              removed = true;
              untrack();
              target.removeListener(event, wrapped);
            }
            return;
          }
          if (isOnce && !removed) {
            removed = true;
            untrack();
          }
          return runInHostScope(scope, () => listener.apply(this, args));
        };
        let byFn = map.get(event);
        if (!byFn) map.set(event, (byFn = new Map()));
        let list = byFn.get(listener);
        if (!list) byFn.set(listener, (list = []));
        const entry = { wrapped, untrack: () => {} };
        list.push(entry);
        const dispose = () => {
          if (removed) return;
          removed = true;
          const idx = list!.indexOf(entry);
          if (idx >= 0) list!.splice(idx, 1);
          if (list!.length === 0) byFn!.delete(listener);
          target.removeListener(event, wrapped);
        };
        untrack = scope.track(bucket, dispose);
        entry.untrack = () => {
          const idx = list!.indexOf(entry);
          if (idx >= 0) list!.splice(idx, 1);
          if (list!.length === 0) byFn!.delete(listener);
          untrack();
        };
        target[method](event, wrapped);
        return proxy;
      };

    const remove = (event: string | symbol, listener: EmitterListenerFn) => {
      const byFn = map.get(event);
      const list = byFn?.get(listener);
      if (list && list.length > 0) {
        const entry = list.pop()!;
        if (list.length === 0) byFn!.delete(listener);
        entry.untrack();
        target.removeListener(event, entry.wrapped);
        return proxy;
      }
      target.removeListener(event, listener);
      return proxy;
    };

    const handlers: Record<string, Function> = {
      on: add("on"),
      addListener: add("addListener"),
      once: add("once"),
      prependListener: add("prependListener"),
      prependOnceListener: add("prependOnceListener"),
      off: remove,
      removeListener: remove,
    };

    const boundMethods = new Map<PropertyKey, { raw: Function; bound: Function }>();
    const proxy: T = new Proxy(target, {
      get(t, prop, receiver) {
        if (typeof prop === "string" && prop in handlers) return handlers[prop];
        const value = Reflect.get(t, prop, t);
        if (typeof value === "function") {
          let cached = boundMethods.get(prop);
          if (!cached || cached.raw !== value) {
            // Called on the target, and keeping the function's own properties: `bind` would drop
            // them (`process.hrtime.bigint`, `process.memoryUsage.rss`).
            cached = { raw: value, bound: new Proxy(value, { apply: (fn, _this, args) => Reflect.apply(fn, t, args) }) };
            boundMethods.set(prop, cached);
          }
          return cached.bound;
        }
        void receiver;
        return value;
      },
      set(t, prop, value) {
        return Reflect.set(t, prop, value, t);
      },
    });
    return proxy;
  }

  private createScopedProcess(): NodeJS.Process {
    const base = this.wrapEmitterProxy(process, "processListeners");
    const stdoutProxy = process.stdout ? this.wrapEmitterProxy(process.stdout as unknown as EventEmitter, "processListeners") : process.stdout;
    const stderrProxy = process.stderr ? this.wrapEmitterProxy(process.stderr as unknown as EventEmitter, "processListeners") : process.stderr;
    return new Proxy(base, {
      get(t, prop) {
        if (prop === "stdout") return stdoutProxy;
        if (prop === "stderr") return stderrProxy;
        return Reflect.get(t, prop, t);
      },
      set(t, prop, value) {
        return Reflect.set(t, prop, value, t);
      },
    });
  }

  /** Creates a generation-scoped facade over `node:fs` (tracks `watch` and `watchFile`). */
  createScopedFs(): typeof nodeFs {
    const scope = this;
    const watchWrapped = ((filename: nodeFs.PathLike, optionsOrListener?: any, maybeListener?: any) => {
      if (scope._disposed) {
        const fake = new (require("node:events").EventEmitter)() as nodeFs.FSWatcher;
        (fake as unknown as { close(): void; ref(): any; unref(): any }).close = () => {};
        (fake as unknown as { ref(): any }).ref = () => fake;
        (fake as unknown as { unref(): any }).unref = () => fake;
        return fake;
      }
      const wrapListener = (fn: Function) => function (this: unknown, ...args: unknown[]) {
        if (scope._disposed) return;
        return runInHostScope(scope, () => fn.apply(this, args));
      };
      let watcher: nodeFs.FSWatcher;
      if (typeof optionsOrListener === "function") {
        watcher = nodeFs.watch(filename, wrapListener(optionsOrListener) as nodeFs.WatchListener<string>);
      } else if (typeof maybeListener === "function") {
        watcher = nodeFs.watch(filename, optionsOrListener, wrapListener(maybeListener) as nodeFs.WatchListener<string>);
      } else {
        watcher = optionsOrListener !== undefined ? nodeFs.watch(filename, optionsOrListener) : nodeFs.watch(filename);
      }
      const origClose = watcher.close.bind(watcher);
      const untrack = scope.track("fsWatchers", () => {
        try { origClose(); } catch {}
      });
      watcher.close = () => {
        untrack();
        origClose();
      };
      return watcher;
    }) as typeof nodeFs.watch;

    const watchFileWrapped = ((filename: nodeFs.PathLike, optionsOrListener: any, maybeListener?: any) => {
      if (scope._disposed) return undefined as unknown as nodeFs.StatWatcher;
      const fn = typeof optionsOrListener === "function" ? optionsOrListener : maybeListener;
      const wrapped = typeof fn === "function"
        ? function (this: unknown, ...args: unknown[]) {
            if (scope._disposed) return;
            return runInHostScope(scope, () => fn.apply(this, args));
          }
        : fn;
      const statWatcher = typeof optionsOrListener === "function"
        ? nodeFs.watchFile(filename, wrapped)
        : nodeFs.watchFile(filename, optionsOrListener, wrapped);
      scope.track("fsWatchers", () => {
        try { nodeFs.unwatchFile(filename, wrapped); } catch {}
      });
      return statWatcher;
    }) as typeof nodeFs.watchFile;

    const facade: typeof nodeFs = new Proxy(liveBuiltin(nodeFs), {
      get(t, prop) {
        if (prop === "default") return facade;
        if (prop === "watch") return watchWrapped;
        if (prop === "watchFile") return watchFileWrapped;
        return Reflect.get(t, prop, t);
      },
    });
    return facade;
  }

  /** Creates a generation-scoped facade over `node:net` (tracks `createServer`). */
  createScopedNet(): typeof nodeNet {
    const scope = this;
    const createServerWrapped = ((...args: any[]) => {
      const server: nodeNet.Server = (nodeNet.createServer as (...a: any[]) => nodeNet.Server)(...args);
      if (scope._disposed) {
        try { server.close(); } catch {}
        return server;
      }
      const untrack = scope.track("servers", () => {
        try { server.close(); } catch {}
      });
      server.once("close", untrack);
      return server;
    }) as typeof nodeNet.createServer;
    const facade: typeof nodeNet = new Proxy(liveBuiltin(nodeNet), {
      get(t, prop) {
        if (prop === "default") return facade;
        if (prop === "createServer") return createServerWrapped;
        return Reflect.get(t, prop, t);
      },
    });
    return facade;
  }

  /** Creates a generation-scoped facade over `node:http` (tracks `createServer`). */
  createScopedHttp(): typeof nodeHttp {
    const scope = this;
    const createServerWrapped = ((...args: any[]) => {
      const server: nodeHttp.Server = (nodeHttp.createServer as (...a: any[]) => nodeHttp.Server)(...args);
      if (scope._disposed) {
        try { server.close(); } catch {}
        return server;
      }
      const untrack = scope.track("servers", () => {
        try {
          server.close();
          server.closeAllConnections?.();
        } catch {}
      });
      server.once("close", untrack);
      return server;
    }) as typeof nodeHttp.createServer;
    const facade: typeof nodeHttp = new Proxy(liveBuiltin(nodeHttp), {
      get(t, prop) {
        if (prop === "default") return facade;
        if (prop === "createServer") return createServerWrapped;
        return Reflect.get(t, prop, t);
      },
    });
    return facade;
  }

  /** Wraps an unsubscribe-returning subscription call (e.g. `onEngineEvent`, `hostWindows.subscribe`, `serveInBrowser`) for THIS generation. */
  trackSubscription<F extends (...args: any[]) => () => void>(fn: F): F {
    const scope = this;
    return (function (this: unknown, ...args: any[]) {
      if (scope._disposed) return () => {};
      const wrappedArgs = args.map((arg) =>
        typeof arg === "function"
          ? function (this: unknown, ...cbArgs: unknown[]) {
              if (scope._disposed) return;
              return runInHostScope(scope, () => (arg as Function).apply(this, cbArgs));
            }
          : arg,
      );
      const off = fn.apply(this, wrappedArgs);
      if (typeof off !== "function") return off;
      let called = false;
      const untrack = scope.track("customDisposers", () => {
        if (called) return;
        called = true;
        try { off(); } catch {}
      });
      return () => {
        if (called) return;
        called = true;
        untrack();
        off();
      };
    }) as F;
  }

  counts(): HostScopeCounts {
    return {
      id: this.id,
      disposed: this._disposed,
      timeouts: this.buckets.timeouts.size,
      intervals: this.buckets.intervals.size,
      processListeners: this.buckets.processListeners.size,
      emitterListeners: this.buckets.emitterListeners.size,
      fsWatchers: this.buckets.fsWatchers.size,
      servers: this.buckets.servers.size,
      customDisposers: this.buckets.customDisposers.size,
    };
  }

  /** Releases every resource owned by this generation; idempotent. */
  dispose(): HostScopeCounts {
    const before = this.counts();
    if (this._disposed) return before;
    this._disposed = true;
    activeScopes.delete(this.id);

    const order: BucketName[] = [
      "timeouts",
      "intervals",
      "fsWatchers",
      "servers",
      "customDisposers",
      "emitterListeners",
      "processListeners",
    ];
    for (const name of order) {
      const set = this.buckets[name];
      const items = [...set];
      set.clear();
      for (const dispose of items) {
        try { dispose(); } catch (error) {
          console.error(`[host-scope] gen ${this.id} ${name} disposer failed:`, error);
        }
      }
    }
    this.numericTimerUntracks.clear();
    return before;
  }
}
