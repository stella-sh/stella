import { createRequire } from "node:module";
import path from "node:path";
import type { Subprocess } from "bun";
import type { HostSwapBuildReply, HostSwapBuildRequest } from "../services/host-swap-child";
import type { HostRuntimeStartOptions, HostRuntimeStarted } from "../services/host-runtime";
import { bridgeListenerCounts } from "./bridge-io";
import {
  HostGenerationScope,
  hostScopeDiagnostics,
  liveHostGenerations,
  runInHostScope,
  trackHostGeneration,
} from "./host-scope";
import type { HostSwapStats } from "./handover";
import { createGenerationModuleResolver } from "./kernel-registry";
import { buildHostRuntimeGraph, inEngineVm, linkHostRuntime, type HostRuntimeGraph } from "../services/hermes-modules";
import type { ModulesBuild } from "../services/ui-modules-format";
import { nativeClearTimeout, nativeSetTimeout } from "./native-timers";
import { hostSwapHooks, inFlightGate, localOwnerServerVault, shortcutVault, trayVault } from "./platform-vault";
import { bunExecutable } from "@stella/node-shared/shared/bun-executable";

/**
 * Boots the host runtime (main and the host services) once, as this process's only generation: from the host bundle's
 * bytecode boot file when it is current, else built from source (in a builder child on Bun, in the engine's VM on the
 * engine). A new version of the host never replaces it in place: updates that change it restart Stella
 * (app-source `restart`), and only interface changes swap into the running window.
 */

export type HostRuntimeExports = {
  getZodNamespace(): object;
  start(options: HostRuntimeStartOptions): Promise<HostRuntimeStarted>;
  checkCanTeardown(): Promise<{ ok: true } | { ok: false; reason: string }>;
  handleControl(req: Request): Promise<Response | null>;
};

const REQUIRED_RUNTIME_FUNCTIONS = ["getZodNamespace", "start", "checkCanTeardown", "handleControl"] as const;

type HostFactoryFn = (
  exports: Record<string, unknown>,
  require: NodeRequire,
  module: { exports: Record<string, unknown> },
  __filename: string,
  __dirname: string,
  setTimeout: typeof globalThis.setTimeout,
  setInterval: typeof globalThis.setInterval,
  clearTimeout: typeof globalThis.clearTimeout,
  clearInterval: typeof globalThis.clearInterval,
  process: NodeJS.Process,
) => void;

type LiveGeneration = {
  id: number;
  scope: HostGenerationScope;
  mod: HostRuntimeExports;
  started: HostRuntimeStarted;
};

type HostRuntimeCode = string | ModulesBuild;
type BuiltHostRuntime = { code: HostRuntimeCode; handoverSchema: number; buildMs: number; inputsCount: number };

type BuilderChild = {
  proc: Subprocess;
  ready: Promise<void>;
  builds: number;
  pending: Map<number, (reply: HostSwapBuildReply) => void>;
};

const STARTUP_TIMEOUT_MS = 60_000;
const BUILD_TIMEOUT_MS = 90_000;
const IDLE_STOP_MS = 20_000;
const RECYCLE_AFTER_BUILDS = 15;
const RECYCLE_ABOVE_MB = 400;

function withKernelTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = nativeSetTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`${label} timed out after ${ms} ms.`));
    }, ms);
    timer.unref?.();
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        nativeClearTimeout(timer);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        nativeClearTimeout(timer);
        reject(error);
      },
    );
  });
}

function validateRuntimeExports(raw: unknown): { ok: true; mod: HostRuntimeExports } | { ok: false; reason: string } {
  if (!raw || typeof raw !== "object") {
    return { ok: false, reason: "The host runtime did not export an object." };
  }
  const obj = raw as Record<string, unknown>;
  const missing = REQUIRED_RUNTIME_FUNCTIONS.filter((name) => typeof obj[name] !== "function");
  if (missing.length > 0) {
    return { ok: false, reason: `The host runtime is missing required exports: ${missing.join(", ")}` };
  }
  return { ok: true, mod: obj as unknown as HostRuntimeExports };
}

function appRoot(): string {
  const fromGlobal = (globalThis as { __stellaAppPath?: string | ((rel: string) => string) }).__stellaAppPath;
  if (typeof fromGlobal === "function") return path.resolve(fromGlobal(""));
  if (typeof fromGlobal === "string" && fromGlobal) return path.resolve(fromGlobal);
  return path.resolve(import.meta.dir, "../../../..");
}

function hostRuntimeEntry(): string {
  return path.join(appRoot(), "packages", "desktop-rune", "host", "services", "host-runtime.ts");
}

function hostSwapChildScript(): string {
  return path.join(appRoot(), "packages", "desktop-rune", "host", "services", "host-swap-child.ts");
}

let nextReqId = 0;
let child: BuilderChild | null = null;
let idleTimer: ReturnType<typeof setTimeout> | null = null;

function retireBuilder(c: BuilderChild | null = child): void {
  if (!c) return;
  if (child === c) child = null;
  try { c.proc.kill(); } catch {}
}

function scheduleIdleStop(): void {
  if (idleTimer) nativeClearTimeout(idleTimer);
  idleTimer = nativeSetTimeout(() => {
    idleTimer = null;
    if (child && child.pending.size === 0) retireBuilder(child);
  }, IDLE_STOP_MS);
  idleTimer.unref?.();
}

function spawnBuilder(): BuilderChild {
  let resolveReady!: () => void;
  let rejectReady!: (err: Error) => void;
  let started = false;
  const c: BuilderChild = {
    proc: null!,
    ready: new Promise((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    }),
    builds: 0,
    pending: new Map(),
  };
  c.ready.catch(() => {});
  let startup: ReturnType<typeof setTimeout> | undefined;
  const script = hostSwapChildScript();
  c.proc = Bun.spawn([bunExecutable(), script], {
    cwd: path.dirname(script),
    env: process.env,
    stdio: ["ignore", "ignore", "inherit"],
    ipc(reply: HostSwapBuildReply) {
      if (reply.id === 0) {
        started = true;
        if (startup) nativeClearTimeout(startup);
        resolveReady();
        return;
      }
      const settle = c.pending.get(reply.id);
      if (settle) {
        c.pending.delete(reply.id);
        settle(reply);
      }
    },
    onExit(_proc, code, signal) {
      if (startup) nativeClearTimeout(startup);
      const why = `Host builder exited (${signal ?? code})`;
      if (!started) rejectReady(new Error(`${why} before it was ready`));
      for (const settle of c.pending.values()) {
        settle({ id: -1, ok: false, error: why, rssMb: 0 });
      }
      c.pending.clear();
      if (child === c) child = null;
    },
  });
  startup = nativeSetTimeout(() => {
    if (started) return;
    rejectReady(new Error(`Host builder didn't start within ${STARTUP_TIMEOUT_MS / 1000} s`));
    try { c.proc.kill(); } catch {}
  }, STARTUP_TIMEOUT_MS);
  startup.unref?.();
  return c;
}

async function buildHostRuntimeInChild(): Promise<Extract<HostSwapBuildReply, { ok: true }>> {
  if (idleTimer) { nativeClearTimeout(idleTimer); idleTimer = null; }
  const c = (child ??= spawnBuilder());
  await c.ready;
  const id = ++nextReqId;
  const entry = hostRuntimeEntry();
  const root = appRoot();
  const reply = await withKernelTimeout(
    new Promise<HostSwapBuildReply>((resolve) => {
      c.pending.set(id, resolve);
      c.proc.send({ id, entry, repoRoot: root, lazyHostChunks: false } satisfies HostSwapBuildRequest);
    }),
    BUILD_TIMEOUT_MS,
    "buildHostRuntimeInChild",
  ).catch((error) => {
    c.pending.delete(id);
    retireBuilder(c);
    throw error;
  });
  c.builds++;
  if (c.builds >= RECYCLE_AFTER_BUILDS || reply.rssMb > RECYCLE_ABOVE_MB) retireBuilder(c);
  else scheduleIdleStop();
  if (!reply.ok) throw new Error(reply.error);
  return reply;
}

let bootGraph: Promise<HostRuntimeGraph> | null = null;

/** In the engine's VM, starts the first host runtime's graph build (off the JS thread, from its snapshot when it holds) as the host starts, so it is ready by the time `bootInitialHostRuntime` asks for it instead of being requested only after the launch frame. */
export function prefetchInitialHostRuntime(): void {
  if (!inEngineVm() || bootGraph || genCounter > 0) return;
  bootGraph = buildHostRuntimeGraph(hostRuntimeEntry());
  bootGraph.catch(() => {});
}

async function buildHostRuntime(): Promise<BuiltHostRuntime> {
  if (!inEngineVm()) return buildHostRuntimeInChild();
  const ahead = bootGraph;
  bootGraph = null;
  const fresh = () => withKernelTimeout(buildHostRuntimeGraph(hostRuntimeEntry()), BUILD_TIMEOUT_MS, "buildHostRuntimeGraph");
  const graph = ahead ? await withKernelTimeout(ahead, BUILD_TIMEOUT_MS, "buildHostRuntimeGraph").catch(fresh) : await fresh();
  return { code: graph.build, handoverSchema: graph.handoverSchema, buildMs: graph.buildMs, inputsCount: graph.inputsCount };
}

process.once("exit", () => {
  if (child) retireBuilder(child);
});

function makeGenRequire(entryFile: string, scope: HostGenerationScope): NodeRequire {
  const baseRequire = createRequire(entryFile);
  const kernelResolver = createGenerationModuleResolver(scope);
  const genRequire = ((id: string) => {
    const intercepted = kernelResolver(id);
    if (intercepted !== undefined) return intercepted;
    return baseRequire(id);
  }) as unknown as NodeRequire;
  genRequire.resolve = baseRequire.resolve;
  genRequire.cache = baseRequire.cache;
  genRequire.extensions = baseRequire.extensions;
  genRequire.main = baseRequire.main;
  return genRequire;
}

function invokeHostFactory(factory: HostFactoryFn, entryFile: string, scope: HostGenerationScope): Record<string, unknown> {
  const mod = { exports: {} as Record<string, unknown> };
  const genRequire = makeGenRequire(entryFile, scope);
  runInHostScope(scope, () => {
    factory.call(
      mod.exports,
      mod.exports,
      genRequire,
      mod,
      entryFile,
      path.dirname(entryFile),
      scope.setTimeout,
      scope.setInterval,
      scope.clearTimeout,
      scope.clearInterval,
      scope.scopedProcess,
    );
  });
  return mod.exports;
}

function evalHostFactoryCode(code: HostRuntimeCode, generation: number, scope: HostGenerationScope): Record<string, unknown> {
  if (typeof code !== "string") {
    const kernelResolver = createGenerationModuleResolver(scope);
    return runInHostScope(scope, () => linkHostRuntime(code, generation, scope, kernelResolver));
  }
  const entryFile = hostRuntimeEntry();
  const factory = (0, eval)(`${code}\n//# sourceURL=${entryFile}?hostgen=${generation}`) as HostFactoryFn;
  return invokeHostFactory(factory, entryFile, scope);
}

function loadHostFactoryBootFile(file: string, scope: HostGenerationScope): Record<string, unknown> {
  const entryFile = hostRuntimeEntry();
  const baseRequire = createRequire(entryFile);
  let factory: HostFactoryFn;
  try {
    factory = baseRequire(file) as HostFactoryFn;
  } finally {
    // Bun keeps required module exports alive after deleting cache entry unless cleared first.
    const cached = baseRequire.cache[file];
    if (cached) cached.exports = {};
    delete baseRequire.cache[file];
  }
  return invokeHostFactory(factory, entryFile, scope);
}

let genCounter = 0;
let lastBuildMs: number | null = null;
let activeGen: LiveGeneration | null = null;

export async function checkActiveCanTeardown(): Promise<{ ok: true } | { ok: false; reason: string }> {
  const gen = activeGen;
  if (!gen) return { ok: false, reason: "no host generation is running" };
  return await runInHostScope(gen.scope, () => gen.mod.checkCanTeardown());
}

export function getHostSwapStats(): HostSwapStats {
  return {
    generation: activeGen?.id ?? 0,
    lastBuildMs,
    liveHostGenerations: liveHostGenerations(),
    inFlightCalls: inFlightGate.inFlightCount,
    scopes: hostScopeDiagnostics(),
    bridgeListeners: bridgeListenerCounts(),
    shortcutCount: shortcutVault.count(),
    trayCount: trayVault.count(),
    localOwnerPort: localOwnerServerVault.port,
    localOwnerWatchers: localOwnerServerVault.watchers.size,
  };
}

const handleControlHook = async (req: Request): Promise<Response | null> => {
  const gen = activeGen;
  if (!gen) return null;
  return await runInHostScope(gen.scope, () => gen.mod.handleControl(req));
};

export async function bootInitialHostRuntime(options: {
  withEngine: boolean;
  exit(code: number): void;
  bootFile?: string | null;
  requireBootFiles?: boolean;
}): Promise<{ window: HostRuntimeStarted["window"] }> {
  const genId = ++genCounter;
  const scope = new HostGenerationScope(genId);

  let mod: HostRuntimeExports | null = null;
  if (options.bootFile) {
    try {
      const checked = validateRuntimeExports(loadHostFactoryBootFile(options.bootFile, scope));
      if (checked.ok) mod = checked.mod;
      else if (options.requireBootFiles) throw new Error(checked.reason);
      else console.error("[host] bytecode host-runtime missing exports, building from source:", checked.reason);
    } catch (error) {
      if (options.requireBootFiles) throw error;
      console.error("[host] bytecode host-runtime failed, building from source:", error);
    }
  }
  if (!mod) {
    if (options.requireBootFiles) throw new Error("[host] missing retained runtime boot file");
    const built = await buildHostRuntime();
    lastBuildMs = built.buildMs;
    const checked = validateRuntimeExports(evalHostFactoryCode(built.code, genId, scope));
    if (!checked.ok) {
      scope.dispose();
      throw new Error(checked.reason);
    }
    mod = checked.mod;
  }

  trackHostGeneration(genId, mod);
  const started = await runInHostScope(scope, () =>
    mod!.start({ generation: genId, withEngine: options.withEngine, exit: options.exit, handover: null }),
  );
  activeGen = { id: genId, scope, mod, started };
  hostSwapHooks.checkCanTeardown = checkActiveCanTeardown;
  hostSwapHooks.getStats = getHostSwapStats;
  hostSwapHooks.handleControl = handleControlHook;
  return { window: started.window };
}