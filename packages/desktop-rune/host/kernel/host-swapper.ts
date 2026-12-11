// Zero-restart Host+Main generation loader and transactional hot-swapper (Kernel anchor).
// Loads Gen 1 (from bytecode `.cache/host/host-runtime.js` on bundled boot or from the isolated
// `host-swap-child.ts` builder on source boot) and swaps to Gen N+1 in place with:
//   - isolated child bundler (recycled on RSS/count/dep-change, stopped when idle)
//   - pre-teardown export contract, schema compatibility, live-media & wire-send checks
//   - AsyncLocalStorage InFlightGate draining (defers cleanly on drain timeout — never tears down mid-call)
//   - transactional shortcut, tray, and protocol handovers
//   - Kernel-owned bounded checks (start, teardown, healthCheck, uiBridge.apply)
//   - Kernel-owned checkout + dependency rollback on native timers (never Gen N closures/timers)
//   - single-coordinator commit (journal/receipt/draft retired ONCE only after host health + UI accept)
//   - guaranteed outcome: healthy live generation with gate open, or real Kernel emergency relaunch.

import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { Subprocess } from "bun";
import type { HostSwapBuildReply, HostSwapBuildRequest } from "../services/host-swap-child";
import type { HostRuntimeStartOptions, HostRuntimeStarted } from "../services/host-runtime";
import { bridgeListenerCounts } from "./bridge-io";
import { takeBackMove, type CheckoutGit } from "./checkout-move";
import {
  currentHostScope,
  HostGenerationScope,
  hostScopeDiagnostics,
  liveHostGenerations,
  runInHostScope,
  trackHostGeneration,
} from "./host-scope";
import {
  HOST_HANDOVER_SCHEMA,
  validateHandover,
  type ApplySettleSpec,
  type HostHandover,
  type HostSwapOutcome,
  type HostSwapStats,
  type KernelRollbackSpec,
} from "./handover";
import { createGenerationModuleResolver } from "./kernel-registry";
import {
  desktopApiVault,
  hostSwapHooks,
  inFlightGate,
  launcherVault,
  localOwnerServerVault,
  shortcutVault,
  trayVault,
  type SwapHostMainRequest,
} from "./platform-vault";
import { app as platformApp } from "../platform/app";
import { releaseSessionGeneration } from "../platform/session";
import { updateHostModule } from "../services/host-modules";
import { buildHostBundle } from "../services/host-bundle";
import { invalidateBootVerifiedHead, stampOfSync } from "../services/source-stamps";

export type HostRuntimeExports = {
  HANDOVER_SCHEMA: number;
  canAdoptHandover(handover: HostHandover): boolean;
  getZodNamespace(): object;
  start(options: HostRuntimeStartOptions): Promise<HostRuntimeStarted>;
  teardown(options?: { keepRuntime?: boolean; settle?: ApplySettleSpec | null }): Promise<HostHandover>;
  healthCheck(): Promise<{ ok: boolean; reason?: string }>;
  checkCanTeardown(): Promise<{ ok: true } | { ok: false; reason: string }>;
  commitHandover(spec: ApplySettleSpec | null): Promise<void>;
  commitRollback(spec: ApplySettleSpec | null, reason: string): Promise<void>;
  finishHotSwappedApply(spec: ApplySettleSpec): Promise<void>;
  handleControl(req: Request): Promise<Response | null>;
};

const REQUIRED_RUNTIME_FUNCTIONS = [
  "canAdoptHandover",
  "getZodNamespace",
  "start",
  "teardown",
  "healthCheck",
  "checkCanTeardown",
  "commitHandover",
  "commitRollback",
  "finishHotSwappedApply",
  "handleControl",
] as const;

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

type SavedGoodSource =
  | { kind: "code"; code: string }
  | { kind: "bootFile"; file: string };

type BuilderChild = {
  proc: Subprocess;
  ready: Promise<void>;
  builds: number;
  pending: Map<number, (reply: HostSwapBuildReply) => void>;
};

// Capture native Kernel timers at module load so recovery/timeouts never depend on a generation scope.
const nativeSetTimeout = globalThis.setTimeout.bind(globalThis);
const nativeClearTimeout = globalThis.clearTimeout.bind(globalThis);

const STARTUP_TIMEOUT_MS = 60_000;
const BUILD_TIMEOUT_MS = 90_000;
const IDLE_STOP_MS = 20_000;
const RECYCLE_AFTER_BUILDS = 15;
const RECYCLE_ABOVE_MB = 400;
const CACHE_REBUILD_DELAY_MS = 5_000;
const CHECK_CAN_TEARDOWN_TIMEOUT_MS = 5_000;
const TEARDOWN_TIMEOUT_MS = 15_000;
const START_TIMEOUT_MS = 30_000;
const HEALTH_TIMEOUT_MS = 10_000;
const UI_APPLY_TIMEOUT_MS = 60_000;
const COMMIT_TIMEOUT_MS = 20_000;
const GIT_CMD_TIMEOUT_MS = 30_000;
const DEP_ROLLBACK_TIMEOUT_MS = 10 * 60_000;
const LAUNCHER_RELAUNCH_EXIT_CODE = 75;

function kernelDelay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = nativeSetTimeout(resolve, ms);
    timer.unref?.();
  });
}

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
    return { ok: false, reason: "Candidate host-runtime did not export an object." };
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.HANDOVER_SCHEMA !== "number" || !Number.isFinite(obj.HANDOVER_SCHEMA)) {
    return { ok: false, reason: "Candidate host-runtime is missing numeric HANDOVER_SCHEMA export." };
  }
  const missing = REQUIRED_RUNTIME_FUNCTIONS.filter((name) => typeof obj[name] !== "function");
  if (missing.length > 0) {
    return { ok: false, reason: `Candidate host-runtime is missing required exports: ${missing.join(", ")}` };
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

// ------------------------------------------------------------------ Kernel-owned git & dependency rollback

async function runKernelCmd(
  cmd: string,
  args: string[],
  options: { cwd: string; env?: Record<string, string | undefined>; input?: string; timeoutMs?: number },
): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([cmd, ...args], {
    cwd: options.cwd,
    env: options.env ? { ...process.env, ...options.env } : process.env,
    stdin: options.input !== undefined ? "pipe" : "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  if (options.input !== undefined && proc.stdin) {
    try {
      proc.stdin.write(options.input);
      proc.stdin.end();
    } catch {}
  }
  let timedOut = false;
  const timeoutMs = options.timeoutMs ?? GIT_CMD_TIMEOUT_MS;
  const timer = nativeSetTimeout(() => {
    timedOut = true;
    try { proc.kill(); } catch {}
  }, timeoutMs);
  timer.unref?.();
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (timedOut) {
      return { code: -1, stdout, stderr: stderr || `${cmd} ${args[0] ?? ""} timed out after ${timeoutMs} ms` };
    }
    return { code, stdout, stderr };
  } finally {
    nativeClearTimeout(timer);
  }
}

/**
 * Kernel-owned disk & dependency rollback. Runs strictly on native Kernel timers and `Bun.spawn`,
 * never on a disposed generation's closures or timers. Returns `{ ok: false }` if EITHER git restore
 * OR dependency reinstall fails (leaving the journal intact so the next start/launcher can recover).
 */
async function rollbackCheckoutAndDeps(
  spec: KernelRollbackSpec,
  why: string,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const { cwd, from, to, installedDeps, installArgs } = spec;
  // Said before git runs: a checkout moved back with no reason in the log is how #74's revert hid (2026-12-03).
  console.error(
    `[host-swap] kernel rollback: putting the checkout back from ${to.slice(0, 12)} to ${from.slice(0, 12)}` +
      `${installedDeps ? " (and its packages)" : ""} because ${why}`,
  );
  const git: CheckoutGit = (args, options) => runKernelCmd("git", args, { cwd, ...options });
  const install = async () => {
    const bun = process.env.STELLA_BUN_PATH?.trim() || "bun";
    let depErr = "";
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) await kernelDelay(300 * attempt);
      const res = await runKernelCmd(
        bun,
        ["install", "--frozen-lockfile", "--ignore-scripts", "--no-summary", ...installArgs],
        { cwd, timeoutMs: DEP_ROLLBACK_TIMEOUT_MS },
      ).catch((err) => ({ code: -1, stdout: "", stderr: err instanceof Error ? err.message : String(err) }));
      if (res.code === 0) return;
      depErr = (res.stderr || res.stdout).trim().slice(-400) || `bun install exited with code ${res.code}`;
      console.error(`[host-swap] kernel dependency rollback attempt ${attempt + 1}/2 failed: ${depErr}`);
    }
    throw new Error(depErr);
  };
  // checkout-move.ts owns the order: taken back and packages owed before git moves, the journal only once git and
  // packages are both back. A failure leaves both for Stella's next settle and the launcher.
  const taken = await takeBackMove({
    git,
    from,
    to,
    why: `kernel rollback: ${why}`,
    ...(installedDeps ? { install } : {}),
    log: (event, fields) => console.error(`[host-swap] ${event}`, JSON.stringify(fields)),
  });
  if (taken.ok) return { ok: true };
  return {
    ok: false,
    reason:
      taken.stage === "git"
        ? `Git checkout rollback incomplete: ${taken.reason}`
        : `Dependency restore failed after rollback: ${taken.reason}`,
  };
}

function triggerKernelEmergencyRelaunch(reason: string): void {
  console.error(`[host-swap] CRITICAL: unrecoverable host swap state (${reason}); triggering emergency relaunch.`);
  const hook = (
    globalThis as { __stellaKernelRelaunchHook?: (why: string) => boolean | void }
  ).__stellaKernelRelaunchHook;
  if (typeof hook === "function") {
    try {
      if (hook(reason) === true) return;
    } catch (error) {
      console.error("[host-swap] __stellaKernelRelaunchHook threw:", error);
    }
  }
  if (launcherVault.present) {
    launcherVault.relaunching = true;
    launcherVault.relaunchRequested = true;
    const ch = launcherVault.channel;
    if (ch && !ch.destroyed) {
      try {
        let exited = false;
        const exitNow = () => {
          if (exited) return;
          exited = true;
          bootExit(LAUNCHER_RELAUNCH_EXIT_CODE);
        };
        const timer = nativeSetTimeout(exitNow, 500);
        timer.unref?.();
        ch.write(`${JSON.stringify({ op: "exiting", code: LAUNCHER_RELAUNCH_EXIT_CODE })}\n`, () => {
          nativeClearTimeout(timer);
          exitNow();
        });
        return;
      } catch {}
    }
    bootExit(LAUNCHER_RELAUNCH_EXIT_CODE);
    return;
  }
  try {
    platformApp.relaunch();
    platformApp.exit(0);
  } catch {
    bootExit(0);
  }
}

// ------------------------------------------------------------------ Isolated child builder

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
  c.proc = Bun.spawn([process.execPath, script], {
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
      const why = `Host swap builder exited (${signal ?? code})`;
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
    rejectReady(new Error(`Host swap builder didn't start within ${STARTUP_TIMEOUT_MS / 1000} s`));
    try { c.proc.kill(); } catch {}
  }, STARTUP_TIMEOUT_MS);
  startup.unref?.();
  return c;
}

export function freshHostBuilder(): void {
  if (child) retireBuilder(child);
}

/** Set once any dependency/zod swap runs after boot, so boot-time lazy chunks are never reused after a dep change. */
let depSwappedSinceBoot = false;

const LAZY_CHUNK_SENSITIVE_PATH = /(?:^|\/)(?:bun\.lock|package\.json|sucrase-loader\.ts|host-bundle-plugin\.ts)$/;

function hasValidLazyHostChunks(root: string, changedPaths: readonly string[]): boolean {
  if (depSwappedSinceBoot) return false;
  if (changedPaths.some((p) => LAZY_CHUNK_SENSITIVE_PATH.test(p.replaceAll("\\", "/")))) return false;
  const dir = (globalThis as { __stellaHostBundleDir?: unknown }).__stellaHostBundleDir;
  if (typeof dir !== "string" || dir.length === 0) return false;
  if (!existsSync(path.join(dir, "lazy-sucrase.js")) || !existsSync(path.join(dir, "lazy-zod.js"))) return false;
  let meta: { stamps?: unknown };
  try {
    meta = JSON.parse(readFileSync(path.join(dir, "lazy-chunks.meta.json"), "utf8")) as { stamps?: unknown };
  } catch {
    return false;
  }
  const stamps = meta?.stamps;
  if (!stamps || typeof stamps !== "object" || Array.isArray(stamps)) return false;
  const entries = Object.entries(stamps as Record<string, unknown>);
  if (entries.length === 0) return false;
  for (let i = 0; i < entries.length; i++) {
    const [key, expected] = entries[i]!;
    if (typeof expected !== "string" || expected.length === 0) return false;
    const abs = path.isAbsolute(key) ? key : path.join(root, key);
    if (stampOfSync(abs) !== expected) return false;
  }
  return true;
}

async function buildHostRuntimeInChild(options: { lazyHostChunks?: boolean; paths?: readonly string[] } = {}): Promise<Extract<HostSwapBuildReply, { ok: true }>> {
  if (idleTimer) { nativeClearTimeout(idleTimer); idleTimer = null; }
  const c = (child ??= spawnBuilder());
  await c.ready;
  const id = ++nextReqId;
  const entry = hostRuntimeEntry();
  const root = appRoot();
  const lazyHostChunks = Boolean(options.lazyHostChunks && hasValidLazyHostChunks(root, options.paths ?? []));
  const reply = await withKernelTimeout(
    new Promise<HostSwapBuildReply>((resolve) => {
      c.pending.set(id, resolve);
      c.proc.send({ id, entry, repoRoot: root, lazyHostChunks } satisfies HostSwapBuildRequest);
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

process.once("exit", () => {
  if (child) retireBuilder(child);
});

// ------------------------------------------------------------------ Generation factory evaluation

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

function evalHostFactoryCode(code: string, generation: number, scope: HostGenerationScope): Record<string, unknown> {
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

// ------------------------------------------------------------------ Swapper state & lifecycle

let genCounter = 0;
let swapsCount = 0;
let rollbacksCount = 0;
let lastSwapMs: number | null = null;
let lastBuildMs: number | null = null;
let lastTeardownMs: number | null = null;
let lastStartMs: number | null = null;
let lastHealthMs: number | null = null;

let activeGen: LiveGeneration | null = null;
let lastGoodSource: SavedGoodSource | null = null;
let bootWithEngine = true;
let bootExit: (code: number) => void = (code) => process.exit(code);

let gcTimer: ReturnType<typeof setTimeout> | null = null;
let cacheRebuildTimer: ReturnType<typeof setTimeout> | null = null;
let swapChain: Promise<unknown> = Promise.resolve();

function schedulePostSwapHousekeeping(): void {
  if (gcTimer) nativeClearTimeout(gcTimer);
  gcTimer = nativeSetTimeout(() => {
    gcTimer = null;
    Bun.gc(true);
    Bun.shrink();
  }, 1_200);
  gcTimer.unref?.();

  if (cacheRebuildTimer) nativeClearTimeout(cacheRebuildTimer);
  cacheRebuildTimer = nativeSetTimeout(() => {
    cacheRebuildTimer = null;
    void buildHostBundle().catch((error) => {
      console.error("[host-swap] background host bundle rebuild failed:", error);
    });
  }, CACHE_REBUILD_DELAY_MS);
  cacheRebuildTimer.unref?.();
}

export function getHostSwapStats(): HostSwapStats {
  return {
    generation: activeGen?.id ?? 0,
    swaps: swapsCount,
    rollbacks: rollbacksCount,
    liveHostGenerations: liveHostGenerations(),
    lastSwapMs,
    lastBuildMs,
    lastTeardownMs,
    lastStartMs,
    lastHealthMs,
    inFlightCalls: inFlightGate.inFlightCount,
    swapping: inFlightGate.swapping,
    scopes: hostScopeDiagnostics(),
    bridgeListeners: bridgeListenerCounts(),
    shortcutCount: shortcutVault.count(),
    trayCount: trayVault.count(),
    localOwnerPort: localOwnerServerVault.port,
    localOwnerWatchers: localOwnerServerVault.watchers.size,
  };
}

// Module-level hook functions (never nested inside `bootInitialHostRuntime` so they never capture Gen 1's lexical scope!).
const swapHostMainHook = (req: SwapHostMainRequest): Promise<HostSwapOutcome> => swapHostMain(req);
const getHostSwapStatsHook = (): HostSwapStats => getHostSwapStats();
const handleControlHook = async (req: Request): Promise<Response | null> => {
  const gen = activeGen;
  if (!gen) return null;
  return await runInHostScope(gen.scope, () => gen.mod.handleControl(req));
};

export async function bootInitialHostRuntime(options: {
  withEngine: boolean;
  exit(code: number): void;
  bootFile?: string | null;
}): Promise<{ window: HostRuntimeStarted["window"] }> {
  bootWithEngine = options.withEngine;
  bootExit = options.exit;

  const genId = ++genCounter;
  const scope = new HostGenerationScope(genId);

  let mod: HostRuntimeExports | null = null;
  let savedSource: SavedGoodSource | null = null;

  if (options.bootFile) {
    try {
      const raw = loadHostFactoryBootFile(options.bootFile, scope);
      const checked = validateRuntimeExports(raw);
      if (checked.ok) {
        mod = checked.mod;
        savedSource = { kind: "bootFile", file: options.bootFile };
      } else {
        console.error("[host-swap] bytecode host-runtime missing exports, building from source:", checked.reason);
      }
    } catch (error) {
      console.error("[host-swap] bytecode host-runtime failed, building from source:", error);
    }
  }

  if (!mod) {
    const built = await buildHostRuntimeInChild();
    lastBuildMs = built.buildMs;
    const raw = evalHostFactoryCode(built.code, genId, scope);
    const checked = validateRuntimeExports(raw);
    if (!checked.ok) {
      scope.dispose();
      throw new Error(checked.reason);
    }
    mod = checked.mod;
    savedSource = { kind: "code", code: built.code };
  }

  trackHostGeneration(genId, mod);
  const started = await runInHostScope(scope, () =>
    mod!.start({ generation: genId, withEngine: options.withEngine, exit: options.exit, handover: null }),
  );
  activeGen = { id: genId, scope, mod, started };
  lastGoodSource = savedSource;

  hostSwapHooks.swapHostMain = swapHostMainHook;
  hostSwapHooks.getStats = getHostSwapStatsHook;
  hostSwapHooks.handleControl = handleControlHook;

  // Return ONLY the Kernel-owned BrowserWindow so `runHost()` never retains Gen 1's `started` object!
  return { window: started.window };
}

/** Reloads `lastGoodSource` after a failed Gen N+1 start, health check, or UI swap. */
async function recoverLastGood(
  handover: HostHandover,
): Promise<{ ok: true; gen: LiveGeneration } | { ok: false; reason: string }> {
  if (!lastGoodSource) return { ok: false, reason: "No previous good generation is cached." };
  const recId = ++genCounter;
  const recScope = new HostGenerationScope(recId);
  const cleanHandover: HostHandover = {
    ...handover,
    appSource: { ...handover.appSource, settle: null, pendingCommit: true },
  };
  let recMod: HostRuntimeExports | null = null;
  try {
    shortcutVault.beginSwap();
    trayVault.beginSwap();
    const raw =
      lastGoodSource.kind === "code"
        ? evalHostFactoryCode(lastGoodSource.code, recId, recScope)
        : loadHostFactoryBootFile(lastGoodSource.file, recScope);
    const checked = validateRuntimeExports(raw);
    if (!checked.ok) {
      throw new Error(checked.reason);
    }
    recMod = checked.mod;
    trackHostGeneration(recId, recMod);
    const recStarted = await withKernelTimeout(
      runInHostScope(recScope, () =>
        recMod!.start({
          generation: recId,
          withEngine: bootWithEngine,
          exit: bootExit,
          handover: cleanHandover,
        }),
      ),
      START_TIMEOUT_MS,
      `recoverLastGood.start(gen ${recId})`,
    );
    shortcutVault.commitSwap();
    trayVault.commitSwap();
    const health = await withKernelTimeout(
      runInHostScope(recScope, () => recMod!.healthCheck()),
      HEALTH_TIMEOUT_MS,
      `recoverLastGood.healthCheck(gen ${recId})`,
    );
    if (!health || health.ok !== true) {
      throw new Error(`Recovered generation failed health check: ${health?.reason ?? "unknown"}`);
    }
    return { ok: true, gen: { id: recId, scope: recScope, mod: recMod, started: recStarted } };
  } catch (error) {
    if (recMod) {
      try {
        await withKernelTimeout(
          runInHostScope(recScope, () => recMod!.teardown({ keepRuntime: true })),
          TEARDOWN_TIMEOUT_MS,
          `recoverLastGood.teardown(gen ${recId})`,
        );
      } catch {}
    }
    desktopApiVault.setProvider(null, null);
    recScope.dispose();
    releaseSessionGeneration(recId);
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

async function rollbackAndRecover(args: {
  failedGen?: { id: number; scope: HostGenerationScope; mod: HostRuntimeExports | null } | null;
  handover: HostHandover;
  req: SwapHostMainRequest;
  reason: string;
  zodUpdated: boolean;
  uiNeedsRestore?: boolean;
  uiReloaded?: boolean;
  onEmergencyRelaunch: (reason: string) => void;
}): Promise<HostSwapOutcome> {
  const { failedGen, handover, req, reason, zodUpdated, uiNeedsRestore, uiReloaded } = args;
  rollbacksCount++;
  console.error(`[host-swap] rolling back (${reason})`);

  let rollbackHandover = handover;
  if (failedGen) {
    if (failedGen.mod) {
      try {
        rollbackHandover = await withKernelTimeout(
          runInHostScope(failedGen.scope, () => failedGen.mod!.teardown({ keepRuntime: true })),
          TEARDOWN_TIMEOUT_MS,
          `rollback.teardown(gen ${failedGen.id})`,
        );
      } catch {}
    }
    desktopApiVault.setProvider(null, null);
    failedGen.scope.dispose();
    releaseSessionGeneration(failedGen.id);
    activeGen = null;
  }

  // Step 1: Kernel-owned disk + dependency rollback (native timers, verified git & deps).
  if (req.rollbackSpec) {
    const diskRollback = await rollbackCheckoutAndDeps(req.rollbackSpec, reason);
    if (!diskRollback.ok) {
      const fullReason = `${reason} (${diskRollback.reason})`;
      args.onEmergencyRelaunch(fullReason);
      return { ok: false, fallback: "restart", reason: fullReason };
    }
  }

  // Step 2: Recover last-good Host+Main generation & verify its health.
  const recovered = await recoverLastGood(rollbackHandover);
  if (!recovered.ok) {
    const fullReason = `${reason} (rollback recovery failed: ${recovered.reason})`;
    activeGen = null;
    args.onEmergencyRelaunch(fullReason);
    return { ok: false, fallback: "restart", reason: fullReason };
  }

  activeGen = recovered.gen;
  if (zodUpdated) {
    try {
      updateHostModule("zod", recovered.gen.mod.getZodNamespace());
    } catch {}
  }

  // Release gate so UI restoration & commitRollback can talk to the recovered generation.
  if (inFlightGate.swapping) inFlightGate.endSwap();

  // Step 3: If UI was touched, restore UI from the rolled-back checkout.
  if (uiNeedsRestore && hostSwapHooks.uiBridge) {
    hostSwapHooks.uiBridge.freshBuilder();
    try {
      let restored = await withKernelTimeout(
        hostSwapHooks.uiBridge.apply(req.paths, { freshBuilder: true, reload: uiReloaded }),
        UI_APPLY_TIMEOUT_MS,
        "rollback.uiBridge.apply",
      );
      if (restored.mode === "failed" && !restored.reloaded) {
        restored = await withKernelTimeout(
          hostSwapHooks.uiBridge.apply(req.paths, { freshBuilder: true, reload: true }),
          UI_APPLY_TIMEOUT_MS,
          "rollback.uiBridge.apply(reload)",
        );
      }
      if (restored.mode === "failed") {
        console.error("[host-swap] UI restore after rollback failed:", restored.error);
      }
    } catch (error) {
      console.error("[host-swap] UI restore after rollback threw:", error);
    }
  }

  // Step 4: Single-coordinator rollback settlement on recovered generation (records rejection,
  // notifies draft agent via live runner, signs restored HEAD, starts background watches).
  try {
    await withKernelTimeout(
      runInHostScope(recovered.gen.scope, () => recovered.gen.mod.commitRollback(req.settle ?? null, reason)),
      COMMIT_TIMEOUT_MS,
      `commitRollback(gen ${recovered.gen.id})`,
    );
  } catch (error) {
    console.error("[host-swap] commitRollback failed:", error);
  }

  schedulePostSwapHousekeeping();
  return { ok: false, fallback: "rolled-back", reason };
}

export function swapHostMain(req: SwapHostMainRequest): Promise<HostSwapOutcome> {
  invalidateBootVerifiedHead();
  // Only the running generation may swap itself out. A replaced one asking (work it still had queued when it was
  // swapped out) would tear down the generation that replaced it and move the checkout on what it remembers.
  const caller = currentHostScope();
  if (caller?.disposed) {
    const reason = `Host swap (${req.reason}) asked by generation ${caller.id}, which was already replaced.`;
    console.error(`[host-swap] refused: ${reason}`);
    return Promise.resolve({ ok: false, fallback: "failed", reason });
  }
  const run = swapChain.then(() => runSwapHostMain(req));
  swapChain = run.catch(() => {});
  return run;
}

async function runSwapHostMain(req: SwapHostMainRequest): Promise<HostSwapOutcome> {
  const prev = activeGen;
  if (!prev) {
    return { ok: false, fallback: "restart", reason: "No active host generation to swap." };
  }
  const t0 = performance.now();
  let toreDownPrev = false;
  let emergencyRelaunched = false;
  const emergencyRelaunchOnce = (reason: string) => {
    if (emergencyRelaunched) return;
    emergencyRelaunched = true;
    triggerKernelEmergencyRelaunch(reason);
  };

  try {
    // Phase 1: Build Gen N+1 in isolated child BEFORE disrupting Gen N.
    if (req.freshBuilder || req.hasDepChanges) {
      freshHostBuilder();
    }
    let built: Extract<HostSwapBuildReply, { ok: true }>;
    try {
      built = await buildHostRuntimeInChild({ lazyHostChunks: !req.hasDepChanges, paths: req.paths });
    } catch (error) {
      return {
        ok: false,
        fallback: "failed",
        reason: `Host runtime build failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    const buildMs = built.buildMs;
    lastBuildMs = buildMs;

    // Pre-check handover schema compatibility BEFORE tearing down live Gen N!
    const currentSchema = prev.mod.HANDOVER_SCHEMA ?? HOST_HANDOVER_SCHEMA;
    if (built.handoverSchema !== currentSchema) {
      return {
        ok: false,
        fallback: "restart",
        reason: `Handover schema changed (${currentSchema} -> ${built.handoverSchema}); real restart required.`,
      };
    }

    // Pre-check live media & active P2P wire sends BEFORE blocking the gate.
    try {
      const preCheck = await withKernelTimeout(
        runInHostScope(prev.scope, () => prev.mod.checkCanTeardown()),
        CHECK_CAN_TEARDOWN_TIMEOUT_MS,
        "checkCanTeardown(pre)",
      );
      if (!preCheck.ok) {
        return { ok: false, fallback: "deferred", reason: preCheck.reason };
      }
    } catch (error) {
      return {
        ok: false,
        fallback: "deferred",
        reason: `Could not verify host is quiet before swap: ${error instanceof Error ? error.message : String(error)}`,
      };
    }

    // Phase 2: Enter InFlightGate, drain external async calls.
    // NEVER tear down Gen N if calls are still active on the wire or live media became busy!
    const drain = await inFlightGate.beginSwap(req.drainTimeoutMs ?? 5_000);
    if (!drain.drained) {
      inFlightGate.endSwap();
      return {
        ok: false,
        fallback: "deferred",
        reason: `Active desktop calls did not finish before swap (${drain.labels.join(", ")}).`,
      };
    }

    // Re-check live media & active wire transfers right before tearing down Gen N (closes race window).
    try {
      const gateCheck = await withKernelTimeout(
        runInHostScope(prev.scope, () => prev.mod.checkCanTeardown()),
        CHECK_CAN_TEARDOWN_TIMEOUT_MS,
        "checkCanTeardown(gated)",
      );
      if (!gateCheck.ok) {
        inFlightGate.endSwap();
        return { ok: false, fallback: "deferred", reason: gateCheck.reason };
      }
    } catch (error) {
      inFlightGate.endSwap();
      return {
        ok: false,
        fallback: "deferred",
        reason: `Could not verify host is quiet before teardown: ${error instanceof Error ? error.message : String(error)}`,
      };
    }

    const tTeardown = performance.now();
    shortcutVault.beginSwap();
    trayVault.beginSwap();
    toreDownPrev = true;

    let handover: HostHandover;
    try {
      handover = await withKernelTimeout(
        runInHostScope(prev.scope, () =>
          prev.mod.teardown({ keepRuntime: true, settle: req.settle ?? null }),
        ),
        TEARDOWN_TIMEOUT_MS,
        `teardown(gen ${prev.id})`,
      );
    } catch (error) {
      desktopApiVault.setProvider(null, null);
      prev.scope.dispose();
      releaseSessionGeneration(prev.id);
      activeGen = null;
      const reason = `Teardown of generation ${prev.id} failed: ${error instanceof Error ? error.message : String(error)}`;
      if (req.rollbackSpec) {
        await rollbackCheckoutAndDeps(req.rollbackSpec, reason).catch(() => undefined);
      }
      emergencyRelaunchOnce(reason);
      return { ok: false, fallback: "restart", reason };
    }

    desktopApiVault.setProvider(null, null);
    const disposedCounts = prev.scope.dispose();
    releaseSessionGeneration(prev.id);
    activeGen = null;
    const teardownMs = Math.round(performance.now() - tTeardown);
    lastTeardownMs = teardownMs;

    const validated = validateHandover(handover, built.handoverSchema);
    if (!validated.ok) {
      return await rollbackAndRecover({
        handover,
        req,
        reason: validated.reason,
        zodUpdated: false,
        onEmergencyRelaunch: emergencyRelaunchOnce,
      });
    }

    // Mark handover as pendingCommit so Gen N+1 suppresses cold-launch reconciliation and never
    // retires the draft, writes receipts, or clears the apply journal until BOTH host health AND UI accept.
    const pendingHandover: HostHandover = {
      ...validated.handover,
      appSource: {
        ...validated.handover.appSource,
        pendingCommit: true,
      },
    };

    // Phase 3 & 4: Evaluate, validate runtime exports, start Gen N+1, AND run bounded healthCheck —
    // ALL inside one unified recovery boundary so no throw/timeout can ever escape with the gate closed!
    const tStart = performance.now();
    const nextId = ++genCounter;
    const nextScope = new HostGenerationScope(nextId);
    let nextMod: HostRuntimeExports | null = null;
    let nextStarted: HostRuntimeStarted | null = null;
    let failureReason: string | null = null;
    let startMs = 0;
    let healthMs = 0;

    try {
      const rawMod = evalHostFactoryCode(built.code, nextId, nextScope);
      const checked = validateRuntimeExports(rawMod);
      if (!checked.ok) {
        failureReason = checked.reason;
      } else {
        nextMod = checked.mod;
        trackHostGeneration(nextId, nextMod);
        if (!nextMod.canAdoptHandover(pendingHandover)) {
          failureReason = `Generation ${nextId} refused handover (schema ${pendingHandover.schema}).`;
        } else {
          nextStarted = await withKernelTimeout(
            runInHostScope(nextScope, () =>
              nextMod!.start({
                generation: nextId,
                withEngine: bootWithEngine,
                exit: bootExit,
                handover: pendingHandover,
              }),
            ),
            START_TIMEOUT_MS,
            `start(gen ${nextId})`,
          );
          shortcutVault.commitSwap();
          trayVault.commitSwap();
          startMs = Math.round(performance.now() - tStart);
          lastStartMs = startMs;

          const tHealth = performance.now();
          const health = await withKernelTimeout(
            runInHostScope(nextScope, () => nextMod!.healthCheck()),
            HEALTH_TIMEOUT_MS,
            `healthCheck(gen ${nextId})`,
          );
          healthMs = Math.round(performance.now() - tHealth);
          lastHealthMs = healthMs;
          if (!health || typeof health !== "object" || health.ok !== true) {
            failureReason = `Post-swap health check failed: ${health?.reason ?? "unknown"}`;
          }
        }
      }
    } catch (error) {
      if (!startMs) {
        startMs = Math.round(performance.now() - tStart);
        lastStartMs = startMs;
      }
      failureReason = `Generation ${nextId} failed during start/health check: ${error instanceof Error ? error.message : String(error)}`;
    }

    // Automatic transactional rollback on export error, start failure, OR failed/thrown/timed-out health check!
    if (failureReason || !nextMod || !nextStarted) {
      return await rollbackAndRecover({
        failedGen: { id: nextId, scope: nextScope, mod: nextMod },
        handover: validated.handover,
        req,
        reason: failureReason ?? "Unknown swap error.",
        zodUpdated: false,
        onEmergencyRelaunch: emergencyRelaunchOnce,
      });
    }

    // Phase 5: Activate Gen N+1 (still with AppSourceService pendingCommit=true!), sync shared zod,
    // release InFlightGate so UI swap can invoke Gen N+1 APIs, and roll back atomically if UI rejects!
    activeGen = { id: nextId, scope: nextScope, mod: nextMod, started: nextStarted };

    let zodUpdated = false;
    if (req.hasDepChanges) {
      try {
        zodUpdated = updateHostModule("zod", nextMod.getZodNamespace());
      } catch (error) {
        console.error("[host-swap] failed to update shared zod module:", error);
      }
    }

    // Release the gate BEFORE running UI swap so IPC & localOwner flow live while AppSourceService
    // stays locked in pendingCommit mode until BOTH host health AND UI swap accept.
    inFlightGate.endSwap();

    let uiSwapped = false;
    if (req.hasUiChanges || req.hasDepChanges || zodUpdated) {
      if (req.hasDepChanges || zodUpdated) {
        hostSwapHooks.uiBridge?.freshBuilder();
      }
      if (hostSwapHooks.uiBridge) {
        let uiFailedReason: string | null = null;
        let uiReloaded = false;
        try {
          const uiRes = await withKernelTimeout(
            hostSwapHooks.uiBridge.apply(req.paths, {
              freshBuilder: Boolean(req.hasDepChanges || zodUpdated),
            }),
            UI_APPLY_TIMEOUT_MS,
            "uiBridge.apply",
          );
          if (uiRes.mode === "failed") {
            uiFailedReason = uiRes.error || "UI failed to render after host swap.";
            uiReloaded = uiRes.reloaded;
          } else {
            uiSwapped = uiRes.mode === "swap" || uiRes.mode === "hot";
          }
        } catch (error) {
          uiFailedReason = error instanceof Error ? error.message : String(error);
        }

        if (uiFailedReason) {
          await inFlightGate.beginSwap(2_000);
          return await rollbackAndRecover({
            failedGen: { id: nextId, scope: nextScope, mod: nextMod },
            handover: validated.handover,
            req,
            reason: uiFailedReason,
            zodUpdated,
            uiNeedsRestore: true,
            uiReloaded,
            onEmergencyRelaunch: emergencyRelaunchOnce,
          });
        }
      }
    }

    // Phase 6: BOTH host healthCheck AND UI apply succeeded! Commit ONCE.
    if (req.hasDepChanges || zodUpdated) depSwappedSinceBoot = true;
    lastGoodSource = { kind: "code", code: built.code };
    swapsCount++;

    try {
      await withKernelTimeout(
        runInHostScope(nextScope, () => nextMod!.commitHandover(req.settle ?? null)),
        COMMIT_TIMEOUT_MS,
        `commitHandover(gen ${nextId})`,
      );
    } catch (error) {
      console.error("[host-swap] commitHandover failed:", error);
    }

    const swapMs = Math.round(performance.now() - t0);
    lastSwapMs = swapMs;
    schedulePostSwapHousekeeping();

    console.error(
      `[host-swap] gen ${prev.id} -> ${nextId} (${req.reason}) in ${swapMs} ms ` +
      `(build ${buildMs}, teardown ${teardownMs}, start ${startMs}, health ${healthMs}; ` +
      `cleaned timers=${disposedCounts.timeouts + disposedCounts.intervals}, listeners=${disposedCounts.emitterListeners + disposedCounts.processListeners}, watchers=${disposedCounts.fsWatchers})`,
    );

    return {
      ok: true,
      generation: nextId,
      swapMs,
      buildMs,
      teardownMs,
      startMs,
      healthMs,
      uiSwapped,
    };
  } catch (error) {
    const reason = `Unexpected error during host swap: ${error instanceof Error ? error.message : String(error)}`;
    console.error("[host-swap]", reason);
    if (toreDownPrev && !activeGen) {
      if (req.rollbackSpec) {
        await rollbackCheckoutAndDeps(req.rollbackSpec, reason).catch(() => undefined);
      }
      emergencyRelaunchOnce(reason);
      return { ok: false, fallback: "restart", reason };
    }
    return { ok: false, fallback: "failed", reason };
  } finally {
    // Guarantee InFlightGate NEVER stays closed on any exit path.
    if (inFlightGate.swapping) inFlightGate.endSwap();
    // Guarantee we never leave the process alive with zero active host generation.
    if (toreDownPrev && !activeGen) {
      emergencyRelaunchOnce("Host swap exited with no active generation.");
    }
  }
}
