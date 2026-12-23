import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import type { Subprocess } from "bun";
import type { ReactNode } from "react";
import type { UiBuildReply, UiBuildRequest } from "./ui-build-child";
import { evaluateInScope, mapBootBundle, type UiScope } from "./ui-scope";
import { treeRoots, uiCacheKey, validUiCache } from "./ui-cache";
import { publishServerEnv } from "./ui-env";
import { requestSharedExeBuild } from "./shared-exe";
import { holdBuild, invalidateBootVerifiedHead } from "./source-stamps";
import { bootMark } from "./boot-trace";
import { uiBuildMode } from "./ui-mode";
import { bytecodeUnits, createUiRegistry, type SwapResult, type UiRegistry, writeUnitPack } from "./ui-registry";
import { installReadyLazy } from "./ui-ready";
import { shareHostModules } from "./host-modules";
import { DEPS_CHUNK_PREFIX, DEPS_KEY, HELPERS_KEY, MODULES_LINES, type ModulesBootFile, type ModulesBuild, type ModulesLines } from "./ui-modules-format";
import { createOxcBuilder, transpilerBinary, uiTranspiler } from "./ui-modules-oxc";
import { inEngineVm } from "./hermes-modules";
import { bunExecutable } from "@stella/node-shared/shared/bun-executable";
import { isPrebuiltReleaseDir } from "@stella/node-shared/shared/prebuilt-release";
import { TRACE, traceRender } from "./trace";

const HOST_ROOT = path.resolve(import.meta.dir, "../../../..");
const CACHE_SETTLE_MS = 1500;
const UI_PACK = "ui";
/** The `ui` pack's pointer (`js_modules.rs` `unit_cache_dir`, jsvm `write_pack`): its pack file, then the unit keys it was written with. */
const UI_PACK_POINTER = path.resolve(import.meta.dir, "../../.cache", (globalThis as { __stellaNative?: { core?: { engine?: string } } }).__stellaNative?.core?.engine === "jsc" ? "js-source" : "js-bytecode", "packs/ui.pack");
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
  root?: string;
  requireBoot?: boolean;
  nextGeneration?: () => number;
  /** Builds only with the engine's oxc transpiler, confined to these folders: never a Bun.build child (it would run build code). */
  confinedTo?: string[];
  requireFrom?: string;
  firstGeneration?: number;
  globals?: () => Record<string, unknown>;
  modules?: "boot" | "swap" | "never";
};

export type UiLoadKind = "fresh" | SwapResult["kind"];

/** A load that finished after its loader was retired or disposed: nothing it built was evaluated. */
export class UiLoaderClosed extends Error {}

/** A boot file and its line map, moved from the tree that built it to this one: every full id under its root or package
 * folder is renamed (unit code names app files relative to the root, so it needs no change). */
const relocated = (boot: ModulesBootFile, lines: ModulesLines, root: string): { boot: ModulesBootFile; lines: ModulesLines; moved: <T>(record: Record<string, T>) => Record<string, T> } => {
  const here = treeRoots(root);
  const from = { root: boot.root ?? "", packages: boot.packages ?? "" };
  if (!from.root || (from.root === here.root && from.packages === here.packages)) return { boot, lines, moved: (record) => record };
  const move = (id: string) =>
    from.packages && id.startsWith(from.packages) ? here.packages + id.slice(from.packages.length) : id.startsWith(from.root) ? here.root + id.slice(from.root.length) : id;
  const moveTagged = (id: string) => (/^[a-z]:/.test(id) ? id.slice(0, 2) + move(id.slice(2)) : move(id));
  const keys = <T>(record: Record<string, T> | undefined, value: (v: T) => T = (v) => v): Record<string, T> =>
    Object.fromEntries(Object.entries(record ?? {}).map(([k, v]) => [move(k), value(v)]));
  return {
    boot: {
      ...boot,
      root: here.root,
      packages: here.packages,
      entry: move(boot.entry),
      graph: keys(boot.graph, (node) => ({ ...node, imports: node.imports.map(moveTagged) })),
      deps: { ...boot.deps, entries: keys(boot.deps.entries) },
      names: keys(boot.names),
      exports: keys(boot.exports),
      ...(boot.pure ? { pure: boot.pure.map(move) } : {}),
      factories: keys(boot.factories),
      lazy: keys(boot.lazy),
    },
    lines: keys(lines, (file) => ({ ...file, starts: keys(file.starts) })),
    moved: (record) => keys(record),
  };
};

type Child = { proc: Subprocess; ready: Promise<void>; builds: number; pending: Map<number, (reply: UiBuildReply) => void> };

export function createUiLoader(loaderOptions: UiLoaderOptions) {
  const options = inEngineVm() ? { ...loaderOptions, bootCache: false } : loaderOptions;
  const root = options.root ?? HOST_ROOT;
  const appRoot = root === HOST_ROOT ? undefined : root;
  const cacheDir = path.join(root, "packages/desktop-rune/.cache/ui");
  const childScript = path.join(root, "packages/desktop-rune/host/services/ui-build-child.ts");
  const recycleAfter = options.recycleAfter ?? 100;
  const recycleAboveMb = options.recycleAboveMb ?? 400;
  const envModules = process.env.STELLA_RUNE_UI_MODULES;
  const oxc = uiTranspiler() === "oxc" || (options.confinedTo && transpilerBinary()) ? createOxcBuilder() : null;
  const modulesFrom = envModules === "0" && !oxc ? "never" : envModules === "boot" || envModules === "swap" ? envModules : options.modules ?? "boot";
  const bootModules = modulesFrom === "boot";
  const cacheKey = () => uiCacheKey({ ...options, modules: bootModules }, root);
  const bundleNext = () => modulesFrom === "never" || (modulesFrom === "swap" && !appRoot && loads <= 1 && !registry);
  const hostRequire = createRequire(options.requireFrom ?? options.entry);
  shareHostModules(options.requireFrom ?? options.entry);
  installReadyLazy(hostRequire("react"));
  let nextId = 0;
  let child: Child | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let synced: { child: Child | null; token: string } | null = null;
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
    c.proc = Bun.spawn([bunExecutable(), childScript], {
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
    // A release slot is immutable: it ships its UI boot file, and nothing is written into it.
    if (isPrebuiltReleaseDir(root)) return;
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
      if (!appRoot) requestSharedExeBuild("UI boot bundle");
    }, CACHE_SETTLE_MS);
    cacheTimer.unref();
  };

  let oxcRequests = 0;
  const oxcSpec = () => ({ entry: options.entry, tsconfig: options.tsconfig, external: options.external, ...(options.confinedTo ? { readRoots: options.confinedTo } : {}) });
  const primeOxc = () => {
    if (!oxc || !registry || synced || disposed) return;
    const started = ++oxcRequests;
    const at = epoch;
    void oxc
      .build(oxcSpec(), { ...registry.have(), syncToken: null })
      .then((modules) => {
        if (disposed || at !== epoch || oxcRequests !== started || synced || !modules.syncToken || modules.deps.code || Object.keys(modules.code).length > 0) return;
        synced = { child: null, token: modules.syncToken };
      })
      .catch(() => {});
  };

  const buildOxc = async (builder: NonNullable<typeof oxc>): Promise<{ code: string; modules?: ModulesBuild; builder: Child | null }> => {
    oxcRequests++;
    cancelCache();
    const current = startFresh ? null : registry;
    const omitCached = !options.globals && bytecodeUnits();
    const request = current
      ? { ...current.have(), syncToken: synced?.token ?? null, omitCached }
      : { have: {}, deps: null, omitCached };
    let modules: ModulesBuild;
    const at = epoch;
    try {
      modules = await builder.build(oxcSpec(), request);
    } catch (error) {
      synced = null;
      throw error;
    }
    stillCurrent(at);
    if (modules.inputs.length > 0) lastInputs = modules.inputs;
    if (options.bootCache && lastInputs.length > 0) scheduleCache(lastInputs);
    return { code: "", modules, builder: null };
  };

  const build = async (): Promise<{ code: string; modules?: ModulesBuild; builder: Child | null }> => {
    if (oxc) return buildOxc(oxc);
    if (options.confinedTo) throw new Error("This engine has no oxc transpiler (--transpile-server), which a confined build needs.");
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

  /**
   * Another release's boot file requires its externals (react, zod…) from its own tree; the running renderer is this
   * host's. Each of that tree's copies is pointed at this host's module first, so one React renders both.
   */
  const shareExternalsWith = (file: string) => {
    if (inEngineVm()) return; // bare specifiers resolve to the shared packages there
    const theirs = createRequire(file);
    const Module = hostRequire("node:module") as new (id: string) => NodeJS.Module;
    for (const spec of options.external) {
      let mine: string;
      let other: string;
      try {
        mine = hostRequire.resolve(spec);
        other = theirs.resolve(spec);
      } catch {
        continue;
      }
      if (mine === other) continue;
      const own = hostRequire.cache[mine] ?? Object.assign(new Module(mine), { filename: mine, loaded: true, exports: hostRequire(spec) });
      theirs.cache[other] = own;
    }
  };

  const first = options.firstGeneration ?? 0;
  let generation = first;
  const nextGeneration = options.nextGeneration ?? (() => ++generation);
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
  let prefetched: ReturnType<typeof build> | null = null;
  let bootBuildStartedAt: number | null = null;
  /** What the last load replaced, until its render commits (`commit`) or fails (`revert`). */
  let staged: { registry: UiRegistry | null; built: UiRegistry | null; liveScope: UiScope | null; startFresh: boolean } | null = null;

  const newRegistry = (lazy?: (file: string) => ReturnType<NonNullable<Parameters<typeof createUiRegistry>[0]["lazy"]>>) =>
    createUiRegistry({ hostRequire, globals: options.globals, nextGeneration, appRoot, lazy, ...(TRACE ? { onRender: traceRender } : {}) });

  const loadBootModules = async (file: string, at: number): Promise<UiRegistry> => {
    const dir = path.dirname(file);
    const lineMap = (await Bun.file(path.join(dir, MODULES_LINES)).json()) as ModulesLines;
    stillCurrent(at);
    const { boot, lines, moved } = relocated(loadBootBundle(file) as unknown as ModulesBootFile, lineMap, root);
    if (Object.keys(boot.lazy).length > 0) holdBuild(file, root);
    const opened = new Set<string>();
    const reg: UiRegistry = newRegistry((module) => {
      const name = boot.lazy[module];
      if (!name || opened.has(name)) return null;
      opened.add(name);
      const own = lines[name];
      if (own) reg.mapFile(own.url, own.starts);
      return { code: moved(loadBootBundle(path.join(dir, name)) as unknown as Record<string, any>), names: boot.names };
    });
    const own = lines["boot.js"];
    if (own) reg.mapFile(own.url, own.starts);
    const { [DEPS_KEY]: depsCode, [HELPERS_KEY]: helpersCode, ...rest } = boot.factories;
    const code: Record<string, any> = {};
    const chunks: Record<string, any> = {};
    for (const [key, factory] of Object.entries(rest)) {
      if (key.startsWith(DEPS_CHUNK_PREFIX)) chunks[key.slice(DEPS_CHUNK_PREFIX.length)] = factory;
      else code[key] = factory;
    }
    try {
      lastSwap = reg.apply({ root: boot.root, packages: boot.packages, entry: boot.entry, graph: boot.graph, code, names: boot.names, exports: boot.exports, pure: boot.pure, helpers: helpersCode ? { hashes: boot.helpers ?? {}, code: helpersCode as any } : undefined, deps: { ...boot.deps, code: depsCode as any, chunks } });
      return reg;
    } catch (error) {
      reg.retireAll();
      throw error;
    }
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
    const id = nextGeneration();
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
  const packUnits = () => {
    if (options.globals || !registry || !bytecodeUnits()) return;
    const keys = registry.unitOrder();
    let written = "";
    try { written = readFileSync(UI_PACK_POINTER, "utf8"); } catch {}
    const packed = new Set(written.split("\n").slice(1));
    if (keys.length === 0 || (keys.length === packed.size && keys.every((key) => packed.has(key)))) return;
    void writeUnitPack(UI_PACK, keys).catch((error) => console.error("[ui] bytecode pack:", error instanceof Error ? error.message : error));
  };

  const settle = () => {
    if (disposed) return;
    if (settleTimer) clearTimeout(settleTimer);
    settleTimer = setTimeout(() => {
      settleTimer = null;
      Bun.gc(true);
      Bun.shrink();
      primeOxc();
      packUnits();
    }, options.settleMs ?? 2000);
    settleTimer.unref();
  };
  const onExit = () => { child?.proc.kill(); cacheChild?.proc.kill(); oxc?.dispose(); };
  process.once("exit", onExit);

  return {
    warm() {
      if (loads > 0 || bootBundle) return;
      if (oxc && inEngineVm() && !options.globals && !options.requireBoot) {
        bootBuildStartedAt = Date.now();
        prefetched = build();
        prefetched.catch(() => {});
      }
      bootBundle = options.bootCache || options.requireBoot ? validUiCache(cacheDir).catch(() => null) : Promise.resolve(null);
      if (!oxc && !appRoot && !options.requireBoot) void bootBundle.then((found) => {
        if (!disposed && !found && loads <= 1 && !registry && !liveScope) child ??= spawnChild();
      }).catch(() => {});
    },
    async hasBootBundle(): Promise<boolean> {
      if (loads > 0) return false;
      if (!bootBundle) this.warm();
      const found = await bootBundle;
      return Boolean(found && found.key === cacheKey());
    },
    async load(): Promise<UiModule> {
      const at = epoch;
      stillCurrent(at);
      this.commit();
      if (loads === 0 && !bootBundle) this.warm();
      const booting = loads++ === 0;
      publishServerEnv();
      if (!booting) invalidateBootVerifiedHead();
      const found = booting ? await bootBundle : null;
      stillCurrent(at);
      const boot = found && found.key === cacheKey() ? found.file : null;
      if (booting && options.requireBoot && !boot) throw new Error(`the interface build in ${cacheDir} doesn't fit this host (${found ? "another build key" : "missing"})`);
      if (boot && appRoot) shareExternalsWith(boot);
      if (boot && bootModules) {
        try {
          registry = await loadBootModules(boot, at);
          lastKind = "fresh";
          bootFrom = "boot file";
          bootMark("ui-boot-bundle");
          settle();
          return registry.entry();
        } catch (error) {
          registry?.retireAll();
          registry = null;
          if (error instanceof UiLoaderClosed || options.requireBoot) throw error;
          console.error("[ui] boot file failed, building the UI:", error);
        }
      }
      let loaded: { value: UiModule; scope: UiScope } | null = null;
      let id = 0;
      if (boot && !bootModules) {
        id = nextGeneration();
        try {
          loaded = evaluateInScope(id, () => {
            mapBootBundle(path.basename(path.dirname(boot)), id);
            return loadBootBundle(boot);
          }, appRoot);
          bootFrom = "boot file";
          bootMark("ui-boot-bundle");
        } catch (error) {
          if (options.requireBoot) throw error;
          console.error("[ui] boot bundle failed, building the UI:", error);
        }
      }
      if (!loaded) {
        const ahead = booting ? prefetched : null;
        if (booting && !ahead) bootBuildStartedAt = Date.now();
        prefetched = null;
        const { code, modules, builder } = await (ahead ?? build());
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
          synced = modules.syncToken && (oxc || child === builder) ? { child: builder, token: modules.syncToken } : null;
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
        id = nextGeneration();
        try {
          loaded = evaluateInScope(id, () => evaluate(code, id), appRoot);
        } catch (error) {
          this.revert();
          throw error;
        }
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
      oxcRequests++;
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
      oxcRequests++;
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
      oxc?.dispose();
      if (child) retire(child);
      synced = null;
    },
  };
}

export type UiTarget = { root: string; release: boolean };

export function createAppUiLoader(options: UiLoaderOptions) {
  let generation = 0;
  const nextGeneration = () => ++generation;
  const invalidateLazyImports = (root: string) => {
    if (inEngineVm()) return;
    const cache = createRequire(options.entry).cache;
    const dir = path.join(root, "packages/desktop-rune/ui") + path.sep;
    // The glob loader imports JSON directly by pathname, outside the UI module graph.
    for (const file of Object.keys(cache)) if (file.startsWith(dir) && file.endsWith(".json")) delete cache[file];
  };
  const open = ({ root, release }: UiTarget, initial = false) => {
    const entry = path.resolve(root, path.relative(HOST_ROOT, options.entry));
    const loader = createUiLoader({
      ...options,
      root,
      entry,
      tsconfig: path.resolve(root, path.relative(HOST_ROOT, options.tsconfig)),
      requireFrom: options.entry,
      nextGeneration,
      requireBoot: initial ? options.requireBoot : release,
    });
    return { root, release, dir: path.dirname(entry), loader };
  };
  let current = open({ root: HOST_ROOT, release: isPrebuiltReleaseDir(HOST_ROOT) }, true);
  let previous: typeof current | null = null;
  const close = (tree: typeof current) => {
    tree.loader.retireAll();
    tree.loader.dispose();
  };
  return {
    tree: () => current,
    warm: () => current.loader.warm(),
    hasBootBundle: () => current.loader.hasBootBundle(),
    bootFrom: () => current.loader.bootFrom(),
    bootBuildStartedAt: () => current.loader.bootBuildStartedAt(),
    freshBuilder: () => current.loader.freshBuilder(),
    lastLoad: () => current.loader.lastLoad(),
    wrap: (node: ReactNode) => current.loader.wrap(node),
    liveGenerations: () => current.loader.liveGenerations(),
    async load(target?: UiTarget, reload = false): Promise<UiModule> {
      if (target && !target.release && (target.root !== current.root || reload)) invalidateLazyImports(target.root);
      if (target && (current.root !== target.root || current.release !== target.release || (reload && target.release))) {
        invalidateBootVerifiedHead();
        const candidate = open(target);
        try {
          const mod = await candidate.loader.load();
          previous = current;
          current = candidate;
          return mod;
        } catch (error) {
          close(candidate);
          throw error;
        }
      }
      if (reload) current.loader.startOver();
      return current.loader.load();
    },
    revert() {
      if (!previous) return current.loader.revert();
      const failed = current;
      current = previous;
      previous = null;
      close(failed);
      return true;
    },
    retireReplaced() {
      current.loader.retireReplaced();
      const old = previous;
      previous = null;
      if (old) close(old);
      return !!old;
    },
  };
}
