import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import type { Subprocess } from "bun";
import type { ReactNode } from "react";
import type { UiBuildReply, UiBuildRequest } from "./ui-build-child";
import { evaluateInScope, type UiScope } from "./ui-scope";
import { uiCacheKey, validUiCache } from "./ui-cache";
import { requestSharedExeBuild } from "./shared-exe";
import { holdBuild, invalidateBootVerifiedHead } from "./source-stamps";
import { bootMark } from "./boot-trace";
import { uiBuildMode } from "./ui-mode";
import { createUiRegistry, type SwapResult, type UiRegistry } from "./ui-registry";
import { installReadyLazy } from "./ui-ready";
import { shareHostModules } from "./host-modules";
import { DEPS_KEY, HELPERS_KEY, MODULES_LINES, type ModulesBootFile, type ModulesBuild, type ModulesLines } from "./ui-modules-format";
import { TRACE, traceRender } from "./trace";

const CHILD = path.join(import.meta.dir, "ui-build-child.ts");
const CACHE_SETTLE_MS = 1500;
const STARTUP_TIMEOUT_MS = 60_000;

export type UiModule = Record<string, any>;

export type UiLoaderOptions = {
  entry: string;
  tsconfig: string;
  external: string[];
  recycleAfter?: number;
  recycleAboveMb?: number;
  settleMs?: number;
  idleStopMs?: number;
  bootCache?: boolean;
  builder?: string;
  requireFrom?: string;
  firstGeneration?: number;
  globals?: () => Record<string, unknown>;
  modules?: "boot" | "swap" | "never";
};

export type UiLoadKind = "fresh" | SwapResult["kind"];

/** A load that finished after its loader was retired or disposed: nothing it built was evaluated. */
export class UiLoaderClosed extends Error {}

type Child = { proc: Subprocess; ready: Promise<void>; builds: number; pending: Map<number, (reply: UiBuildReply) => void> };

export function createUiLoader(options: UiLoaderOptions) {
  const recycleAfter = options.recycleAfter ?? 100;
  const recycleAboveMb = options.recycleAboveMb ?? 400;
  const envModules = process.env.STELLA_RUNE_UI_MODULES;
  const modulesFrom = envModules === "0" ? "never" : envModules === "boot" || envModules === "swap" ? envModules : options.modules ?? "boot";
  const bootModules = modulesFrom === "boot";
  const bundleNext = () => modulesFrom === "never" || (modulesFrom === "swap" && loads <= 1 && !registry);
  const hostRequire = createRequire(options.requireFrom ?? options.entry);
  shareHostModules(options.requireFrom ?? options.entry);
  installReadyLazy(hostRequire("react"));
  let nextId = 0;
  let child: Child | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let synced: { child: Child; token: string } | null = null;
  let lastInputs: string[] = [];
  let disposed = false;
  let epoch = 0;
  const stillCurrent = (at: number) => {
    if (disposed) throw new UiLoaderClosed("the UI loader was disposed");
    if (at !== epoch) throw new UiLoaderClosed("the UI loader was retired while this load was in flight");
  };

  const spawnChild = (onGone: (c: Child) => void = (c) => { if (child === c) child = null; }): Child => {
    let resolveReady!: () => void;
    let rejectReady!: (error: Error) => void;
    let started = false;
    const c: Child = { proc: null!, ready: new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; }), builds: 0, pending: new Map() };
    c.ready.catch(() => undefined);
    let startup: ReturnType<typeof setTimeout> | undefined;
    c.proc = Bun.spawn([process.execPath, options.builder ?? CHILD], {
      cwd: path.dirname(options.entry),
      env: { ...process.env, NODE_ENV: uiBuildMode() },
      stdio: ["ignore", "ignore", "inherit"],
      ipc(reply: UiBuildReply) {
        if (reply.id === 0) {
          started = true;
          clearTimeout(startup);
          return resolveReady();
        }
        c.pending.get(reply.id)?.(reply);
        c.pending.delete(reply.id);
      },
      onExit(_proc, code, signal) {
        clearTimeout(startup);
        const why = `UI builder exited (${signal ?? code})`;
        if (!started) rejectReady(new Error(`${why} before it was ready`));
        for (const settle of c.pending.values()) settle({ id: -1, ok: false, error: why, rssMb: 0 });
        c.pending.clear();
        onGone(c);
      },
    });
    startup = setTimeout(() => {
      if (started) return;
      rejectReady(new Error(`UI builder didn't start within ${STARTUP_TIMEOUT_MS / 1000} s`));
      c.proc.kill();
    }, STARTUP_TIMEOUT_MS);
    startup.unref();
    return c;
  };

  const retire = (c: Child) => {
    if (child === c) child = null;
    if (synced?.child === c) synced = null;
    c.proc.kill();
  };

  const stopWhenIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (child && child.pending.size === 0) retire(child);
    }, options.idleStopMs ?? 20_000);
    idleTimer.unref();
  };

  let cacheTimer: ReturnType<typeof setTimeout> | null = null;
  let cacheChild: Child | null = null;
  const cancelled = new WeakSet<Child>();
  const cancelCache = () => {
    if (cacheTimer) { clearTimeout(cacheTimer); cacheTimer = null; }
    const c = cacheChild;
    cacheChild = null;
    if (c) cancelled.add(c);
    c?.proc.kill();
  };
  const scheduleCache = (inputs: string[]) => {
    cancelCache();
    cacheTimer = setTimeout(async () => {
      cacheTimer = null;
      const c = (cacheChild = spawnChild((gone) => { if (cacheChild === gone) cacheChild = null; }));
      try { os.setPriority(c.proc.pid, os.constants.priority.PRIORITY_LOW); } catch {}
      try {
        await c.ready;
      } catch (error) {
        if (cancelled.has(c)) return;
        console.error("[ui] boot file builder failed:", error instanceof Error ? error.message : error);
        if (cacheChild === c) cancelCache();
        return;
      }
      if (cacheChild !== c) return;
      const id = ++nextId;
      await new Promise<UiBuildReply>((resolve) => {
        c.pending.set(id, resolve);
        c.proc.send({ id, entry: options.entry, tsconfig: options.tsconfig, external: options.external, writeCache: inputs, modules: bootModules ? { have: {}, deps: null } : undefined } satisfies UiBuildRequest);
      });
      if (cacheChild === c) cancelCache();
      requestSharedExeBuild("UI boot bundle");
    }, CACHE_SETTLE_MS);
    cacheTimer.unref();
  };

  const build = async (): Promise<{ code: string; modules?: ModulesBuild; builder: Child }> => {
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
    cancelCache();
    const at = epoch;
    const c = (child ??= spawnChild());
    await c.ready;
    stillCurrent(at);
    const id = ++nextId;
    const canSync = !startFresh && registry !== null && synced !== null && synced.child === c;
    const modules = bundleNext()
      ? undefined
      : canSync
        ? { have: {}, deps: registry!.depsHash(), helpers: registry!.sharedHelpers()?.hashes ?? null, syncToken: synced!.token }
        : ((startFresh ? null : registry?.have()) ?? { have: {}, deps: null });
    const reply = await new Promise<UiBuildReply>((resolve) => {
      c.pending.set(id, resolve);
      c.proc.send({ id, entry: options.entry, tsconfig: options.tsconfig, external: options.external, cache: options.bootCache, modules } satisfies UiBuildRequest);
    });
    stillCurrent(at);
    c.builds++;
    if (c.builds >= recycleAfter || reply.rssMb > recycleAboveMb) retire(c);
    else stopWhenIdle();
    if (!reply.ok) {
      synced = null;
      throw new Error(reply.error);
    }
    if (reply.inputs && reply.inputs.length > 0) lastInputs = reply.inputs;
    if (options.bootCache && (reply.inputs || lastInputs.length > 0)) scheduleCache(reply.inputs ?? lastInputs);
    return { code: reply.code, modules: reply.modules, builder: c };
  };

  const evaluate = (code: string, generation: number): UiModule => {
    const filename = options.entry;
    const module = { exports: {} as UiModule };
    const globals = options.globals?.();
    const names = Object.keys(globals ?? {}).filter((name) => /^[A-Za-z_$][\w$]*$/.test(name));
    const source = globals
      ? `(function (__globals) { var ${names.map((n) => `${n} = __globals.${n}`).join(", ")}; return (${code}\n); })\n//# sourceURL=${filename}?swap=${generation}`
      : `${code}\n//# sourceURL=${filename}?swap=${generation}`;
    const evaluated = (0, eval)(source);
    const factory = (globals ? evaluated(globals) : evaluated) as (...args: unknown[]) => void;
    factory.call(module.exports, module.exports, hostRequire, module, filename, path.dirname(filename));
    return module.exports;
  };

  const loadBootBundle = (file: string): UiModule => {
    try {
      return hostRequire(file) as UiModule;
    } finally {
      // Bun keeps a required module's exports alive after its cache entry goes.
      const cached = hostRequire.cache[file];
      if (cached) cached.exports = {};
      delete hostRequire.cache[file];
    }
  };

  const first = options.firstGeneration ?? 0;
  let generation = first;
  let loads = 0;
  let bootBundle: ReturnType<typeof validUiCache> | null = null;
  let liveScope: UiScope | null = null;
  const replaced: UiScope[] = [];
  const alive = new Set<number>();
  const collected = new FinalizationRegistry<number>((id) => alive.delete(id));
  let registry: UiRegistry | null = null;
  const replacedRegistries: UiRegistry[] = [];
  let startFresh = false;
  let lastKind: UiLoadKind = "fresh";
  let lastSwap: SwapResult | null = null;
  let bootFrom: "boot file" | "built" | null = null;
  let bootBuildStartedAt: number | null = null;
  /** What the last load replaced, until its render commits (`commit`) or fails (`revert`). */
  let staged: { registry: UiRegistry | null; built: UiRegistry | null; liveScope: UiScope | null; startFresh: boolean } | null = null;

  const newRegistry = (lazy?: (file: string) => ReturnType<NonNullable<Parameters<typeof createUiRegistry>[0]["lazy"]>>) =>
    createUiRegistry({ hostRequire, globals: options.globals, nextGeneration: () => ++generation, lazy, ...(TRACE ? { onRender: traceRender } : {}) });

  const loadBootModules = async (file: string, at: number): Promise<UiRegistry> => {
    const dir = path.dirname(file);
    const lines = (await Bun.file(path.join(dir, MODULES_LINES)).json()) as ModulesLines;
    stillCurrent(at);
    const boot = loadBootBundle(file) as unknown as ModulesBootFile;
    if (Object.keys(boot.lazy).length > 0) holdBuild(file);
    const opened = new Set<string>();
    const reg: UiRegistry = newRegistry((module) => {
      const name = boot.lazy[module];
      if (!name || opened.has(name)) return null;
      opened.add(name);
      const own = lines[name];
      if (own) reg.mapFile(own.url, own.starts);
      return { code: loadBootBundle(path.join(dir, name)) as unknown as Record<string, any>, names: boot.names };
    });
    const own = lines["boot.js"];
    if (own) reg.mapFile(own.url, own.starts);
    const { [DEPS_KEY]: depsCode, [HELPERS_KEY]: helpersCode, ...code } = boot.factories;
    lastSwap = reg.apply({ entry: boot.entry, graph: boot.graph, code: code as Record<string, any>, names: boot.names, exports: boot.exports, helpers: helpersCode ? { hashes: boot.helpers ?? {}, code: helpersCode as any } : undefined, deps: { ...boot.deps, code: depsCode as any } });
    return reg;
  };

  const applyModules = (modules: ModulesBuild): UiModule => {
    let previous: UiRegistry | null = null;
    const startingOver = startFresh;
    startFresh = false;
    const before = registry;
    if (registry && (startingOver || !registry.accepts(modules))) {
      replacedRegistries.push(registry);
      track(registry.entry());
      previous = registry;
      registry = null;
    }
    const fresh = !registry;
    if (!registry) {
      registry = newRegistry();
      if (previous) registry.adoptHelpers(previous);
    }
    if (loads > 1) staged = { registry: before, built: registry, liveScope, startFresh: startingOver };
    lastSwap = registry.apply(modules);
    lastKind = fresh ? "fresh" : lastSwap.kind === "boot" ? "fresh" : lastSwap.kind;
    return registry.entry();
  };

  const track = (value: UiModule) => {
    const id = ++generation;
    alive.add(id);
    let root: unknown;
    try { root = value.Root ?? value.App ?? value; } catch { root = value; }
    collected.register(root as object, id);
  };

  const replaceBundle = () => {
    if (liveScope) replaced.push(liveScope);
    liveScope = null;
  };
  let settleTimer: ReturnType<typeof setTimeout> | null = null;
  const settle = () => {
    if (disposed) return;
    if (settleTimer) clearTimeout(settleTimer);
    settleTimer = setTimeout(() => {
      settleTimer = null;
      Bun.gc(true);
      Bun.shrink();
    }, options.settleMs ?? 2000);
    settleTimer.unref();
  };
  const onExit = () => { child?.proc.kill(); cacheChild?.proc.kill(); };
  process.once("exit", onExit);

  return {
    warm() {
      if (loads > 0 || bootBundle) return;
      bootBundle = options.bootCache ? validUiCache().catch(() => null) : Promise.resolve(null);
      void bootBundle.then((found) => { if (!found && loads <= 1 && !registry && !liveScope) child ??= spawnChild(); });
    },
    async hasBootBundle(): Promise<boolean> {
      if (loads > 0) return false;
      if (!bootBundle) this.warm();
      const found = await bootBundle;
      return Boolean(found && found.key === uiCacheKey({ ...options, modules: bootModules }));
    },
    async load(): Promise<UiModule> {
      const at = epoch;
      stillCurrent(at);
      this.commit();
      if (loads === 0 && !bootBundle) this.warm();
      const booting = loads++ === 0;
      if (!booting) invalidateBootVerifiedHead();
      const found = booting ? await bootBundle : null;
      stillCurrent(at);
      const boot = found && found.key === uiCacheKey({ ...options, modules: bootModules }) ? found.file : null;
      if (boot && bootModules) {
        try {
          registry = await loadBootModules(boot, at);
          lastKind = "fresh";
          bootFrom = "boot file";
          bootMark("ui-boot-bundle");
          settle();
          return registry.entry();
        } catch (error) {
          if (error instanceof UiLoaderClosed) throw error;
          registry?.retireAll();
          registry = null;
          console.error("[ui] boot file failed, building the UI:", error);
        }
      }
      let loaded: { value: UiModule; scope: UiScope } | null = null;
      let id = 0;
      if (boot && !bootModules) {
        id = ++generation;
        try {
          loaded = evaluateInScope(id, () => loadBootBundle(boot));
          bootFrom = "boot file";
          bootMark("ui-boot-bundle");
        } catch (error) {
          console.error("[ui] boot bundle failed, building the UI:", error);
        }
      }
      if (!loaded) {
        if (booting) bootBuildStartedAt = Date.now();
        const { code, modules, builder } = await build();
        if (booting) bootFrom = "built";
        bootMark("ui-built");
        if (modules) {
          let value: UiModule;
          try {
            value = applyModules(modules);
          } catch (error) {
            this.revert();
            synced = null;
            throw error;
          }
          synced = modules.syncToken && child === builder ? { child: builder, token: modules.syncToken } : null;
          replaceBundle();
          settle();
          return value;
        }
        synced = null;
        if (!booting) staged = { registry, built: null, liveScope, startFresh };
        startFresh = false;
        if (registry) {
          replacedRegistries.push(registry);
          track(registry.entry());
          registry = null;
        }
        id = ++generation;
        loaded = evaluateInScope(id, () => evaluate(code, id));
      }
      const { value, scope } = loaded;
      alive.add(id);
      collected.register(value.Root ?? value.App ?? value, id);
      replaceBundle();
      liveScope = scope;
      lastKind = "fresh";
      lastSwap = null;
      settle();
      return value;
    },
    bootFrom: () => bootFrom,
    /** When the build the first load used started reading sources: saves after it may not be in that load. */
    bootBuildStartedAt: () => bootBuildStartedAt,
    lastLoad(): { kind: UiLoadKind; swap: SwapResult | null } {
      return { kind: lastKind, swap: lastSwap };
    },
    wrap(node: ReactNode): ReactNode {
      return registry ? registry.wrap(node) : node;
    },
    /** Keeps what the last load built once its render committed; what it replaced is retired by `retireReplaced`. */
    commit() {
      staged = null;
      registry?.commit();
    },
    /**
     * Takes the last load back after its render failed: the modules (or the bundle) it replaced become current again,
     * what it built is retired, and the next render remounts. False when there is nothing to take back.
     */
    revert(): boolean {
      const s = staged;
      staged = null;
      if (!s) return false;
      synced = null;
      lastSwap = null;
      lastKind = "fresh";
      if (s.built && s.built === s.registry) return s.built.revert();
      const failed = registry;
      registry = s.registry;
      if (failed && failed !== s.registry) failed.retireAll();
      if (s.registry) {
        const at = replacedRegistries.indexOf(s.registry);
        if (at >= 0) replacedRegistries.splice(at, 1);
        s.registry.remount();
      }
      if (liveScope !== s.liveScope) {
        liveScope?.dispose();
        const at = s.liveScope ? replaced.indexOf(s.liveScope) : -1;
        if (at >= 0) replaced.splice(at, 1);
        liveScope = s.liveScope;
      }
      startFresh = s.startFresh;
      return true;
    },
    retireReplaced() {
      this.commit();
      for (const scope of replaced.splice(0)) scope.dispose();
      registry?.retireReplaced();
      for (const old of replacedRegistries.splice(0)) old.retireAll();
    },
    retireAll() {
      epoch++;
      staged = null;
      if (settleTimer) { clearTimeout(settleTimer); settleTimer = null; }
      synced = null;
      this.retireReplaced();
      liveScope?.dispose();
      liveScope = null;
      registry?.retireAll();
      registry = null;
    },
    liveGenerations(): number[] {
      const live = registry ? [first + loads] : [];
      return [...live, ...alive, ...(registry?.leaked() ?? [])];
    },
    startOver() {
      startFresh = true;
      synced = null;
    },
    freshBuilder() {
      if (child) retire(child);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      epoch++;
      process.off("exit", onExit);
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
      if (settleTimer) { clearTimeout(settleTimer); settleTimer = null; }
      cancelCache();
      if (child) retire(child);
      synced = null;
    },
  };
}
