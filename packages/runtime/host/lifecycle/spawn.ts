import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { delimiter, join } from "node:path";
import { getSystemErrorName } from "node:util";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as Scope from "effect/Scope";
import { runtimeIpcListenUrl, type RuntimePaths } from "@stella/node-shared/worker/runtime-paths.js";
import { rotateLogIfOversized } from "../../observability/rotate-file.js";
import { getFileLogger } from "@stella/node-shared/observability/file-logger.js";
import { killWorkerProcess, takeDeliberateStop } from "./kill.js";
import { tryHoldKernelLock } from "@stella/node-shared/shared/kernel-lock.js";
import { readLiveLockOwner } from "@stella/node-shared/shared/owner-lock.js";
import { readProcessIdentity } from "@stella/node-shared/shared/process-identity.js";
import { markRuntimeAotFailed, RUNTIME_AOT_STAMP_ENV } from "../../kernel/shared/runtime-aot.js";
import { WORKER_EXIT } from "../../worker/exit-codes.js";
import { WorkerStartFailedError } from "./errors.js";
import type { LifecycleStartOptions } from "./options.js";

const AOT_START_GRACE_MS = 30_000;

const CRASH_SIGNALS: ReadonlySet<string> = new Set([
  "SIGSEGV",
  "SIGBUS",
  "SIGILL",
  "SIGFPE",
  "SIGABRT",
  "SIGTRAP",
  "SIGSYS",
]);

const TRANSIENT_LAUNCH_ERRORS: ReadonlySet<string> = new Set([
  "EAGAIN",
  "EMFILE",
  "ENFILE",
  "ENOMEM",
  "ETXTBSY",
  "EBUSY",
  "EINTR",
]);

export type WorkerEnding = "failed" | "unavailable" | "contended" | "stopped";

export type WorkerEnd = {
  readonly ending: WorkerEnding;
  readonly detail: string;
  readonly aotQuarantined: boolean;
};

type Verdict = Pick<WorkerEnd, "ending" | "detail">;

const classifyLaunchError = (
  code: string | undefined,
): { ending: "failed" | "unavailable"; detail: string } => {
  const name = code ?? "UNKNOWN";
  return {
    ending: TRANSIENT_LAUNCH_ERRORS.has(name) ? "unavailable" : "failed",
    detail: `launch ${name}`,
  };
};

const classifyExit = (
  pid: number | undefined,
  launched: boolean,
  code: number | null,
  signal: NodeJS.Signals | null,
): Verdict => {
  if (!launched && typeof code === "number" && code < 0) {
    // A launch that failed can report its errno as a negative exit code.
    let name: string | undefined;
    try {
      name = getSystemErrorName(code);
    } catch {
      name = undefined;
    }
    return classifyLaunchError(name);
  }
  const detail = signal ? `signal ${signal}` : `exit ${String(code)}`;
  if (takeDeliberateStop(pid)) return { ending: "stopped", detail: `${detail}, stopped by this host` };
  if (signal) return { ending: CRASH_SIGNALS.has(signal) ? "failed" : "stopped", detail };
  if (code === 0) return { ending: "stopped", detail };
  if (code === WORKER_EXIT.contended) return { ending: "contended", detail };
  return { ending: "failed", detail };
};

const spawnedIdentity = new WeakMap<ChildProcess, string | null>();

let cachedBunBinaryPath: string | null = null;
export const resolveBunBinaryPath = (): string => {
  if (cachedBunBinaryPath) return cachedBunBinaryPath;
  const candidates: string[] = [];
  const add = (value: string | undefined) => {
    const trimmed = value?.trim();
    if (trimmed) candidates.push(trimmed);
  };
  add(process.env.STELLA_BUN_PATH);
  add(process.env.BUN_PATH);
  const resourcesPath = process.env.STELLA_APP_RESOURCES_PATH?.trim();
  if (resourcesPath) {
    add(
      join(
        resourcesPath,
        "bin",
        process.platform === "win32" ? "bun.exe" : "bun",
      ),
    );
  }
  const homeDir = process.env.HOME || process.env.USERPROFILE;
  if (homeDir) {
    add(
      join(
        homeDir,
        ".bun",
        "bin",
        process.platform === "win32" ? "bun.exe" : "bun",
      ),
    );
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      cachedBunBinaryPath = candidate;
      return candidate;
    }
  }
  return "bun";
};

/**
 * The runtime is started through this, so it holds nothing of the app's but
 * its own stdio. A child keeps every descriptor of its parent that is not
 * close-on-exec, and Chromium leaves some that way: the runtime held the
 * app's profile files and, under a debugging port, its listening socket, so
 * a runtime that outlived its app kept the next one from opening that port.
 */
export const CLOSE_INHERITED_THEN_EXEC =
  'for fd in /dev/fd/*; do n=${fd##*/}; if [ "$n" -gt 2 ] 2>/dev/null; then eval "exec $n>&-" 2>/dev/null; fi; done; exec "$@"';
export const BASH = "/bin/bash";

export const onPath = (command: string): string | null => {
  if (command.includes("/")) return existsSync(command) ? command : null;
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (dir && existsSync(join(dir, command))) return join(dir, command);
  }
  return null;
};

type SpawnedWorker = {
  readonly child: ChildProcess;
  readonly program: string;
  readonly ended: Promise<WorkerEnd>;
};

const spawnDetachedWorkerProcess = (
  options: LifecycleStartOptions,
  paths: RuntimePaths,
): SpawnedWorker => {
  const aot = options.workerExecutable;
  const args = [
    ...(aot ? [] : ["run", options.workerEntryPath]),
    "--listen",
    runtimeIpcListenUrl(paths.socketPath),
    "--stella-root",
    options.stellaAppDir,
  ];
  if (options.idleShutdownMs && options.idleShutdownMs > 0) {
    args.push("--idle-shutdown-ms", String(options.idleShutdownMs));
  }
  mkdirSync(paths.logDir, { recursive: true });
  rotateLogIfOversized(paths.logFile);
  const logFd = openSync(paths.logFile, "a");
  // bun ignores NODE_COMPILE_CACHE, so every cold spawn re-parses the ~2.5MB
  // kernel entry bundle from scratch.
  let transpilerCachePath: string | undefined;
  try {
    transpilerCachePath = join(paths.rootDir, "bun-transpiler-cache");
    mkdirSync(transpilerCachePath, { recursive: true });
  } catch {
    transpilerCachePath = undefined;
  }
  const bunBinaryPath = options.bunBinaryPath ?? resolveBunBinaryPath();
  const program = aot?.path ?? bunBinaryPath;
  const spawnedAt = Date.now();
  const conclude = (verdict: Verdict, pid: number | undefined, fields: Record<string, unknown>): WorkerEnd => {
    const aotQuarantined =
      Boolean(aot) && verdict.ending === "failed" && Date.now() - spawnedAt < AOT_START_GRACE_MS;
    if (aot && aotQuarantined) markRuntimeAotFailed(options.env?.STELLA_APP_DIR ?? options.stellaAppDir, aot.stamp, verdict.detail);
    getFileLogger()?.process("worker.exited", {
      pid,
      ...fields,
      ending: verdict.ending,
      detail: verdict.detail,
      ...(aot ? { aot: true, aotQuarantined } : {}),
    });
    return { ...verdict, aotQuarantined };
  };
  let child: ChildProcess;
  try {
    if (options.env?.NODE_ENV === "development") {
      console.warn(`[runtime-host] Detached worker logs: ${paths.logFile}`);
    }
    // Only Chromium/Electron leaks non-CLOEXEC descriptors (profile files, debugging port) to children.
    // Bun/Node hosts set FD_CLOEXEC natively, so spawning directly avoids a /bin/bash fork+exec per worker boot.
    const needsBashFdClose = Boolean(process.versions.electron) && process.platform !== "win32" && existsSync(BASH);
    const found = needsBashFdClose ? onPath(program) : null;
    const [command, commandArgs] = found
      ? [BASH, ["-c", CLOSE_INHERITED_THEN_EXEC, "stella-runtime", found, ...args]]
      : [program, args];
    child = spawn(command, commandArgs, {
      // Bun on Windows ends a child that isn't detached with its parent (kill-on-close job): the worker has to
      // outlive a host that dies with work in flight.
      detached: true,
      stdio: ["ignore", logFd, logFd],
      env: {
        ...process.env,
        STELLA_BUN_PATH: bunBinaryPath,
        ...(aot ? { [RUNTIME_AOT_STAMP_ENV]: aot.stamp } : {}),
        ...(transpilerCachePath
          ? { BUN_RUNTIME_TRANSPILER_CACHE_PATH: transpilerCachePath }
          : {}),
        ...(options.env ?? {}),
        ...(options.hostExecutablePath
          ? { STELLA_HOST_EXECUTABLE_PATH: options.hostExecutablePath }
          : {}),
      },
      windowsHide: true,
    });
  } catch (error) {
    const verdict = classifyLaunchError((error as NodeJS.ErrnoException)?.code);
    const { aotQuarantined } = conclude(verdict, undefined, {});
    throw new WorkerStartFailedError({
      program,
      ending: verdict.ending,
      detail: `${verdict.detail}: ${error instanceof Error ? error.message : String(error)}`,
      aotQuarantined,
    });
  } finally {
    closeSync(logFd);
  }
  child.unref();
  const pid = child.pid;
  let launched = false;
  let settled = false;
  let settle!: (end: WorkerEnd) => void;
  const ended = new Promise<WorkerEnd>((resolve) => {
    settle = (end) => {
      if (settled) return;
      settled = true;
      resolve(end);
    };
  });
  child.once("spawn", () => {
    launched = true;
  });
  child.on("error", (error: NodeJS.ErrnoException) => {
    if (launched || settled) return;
    settle(conclude(classifyLaunchError(error.code), pid, { error: error.message }));
  });
  child.once("exit", (code, signal) => {
    if (settled) return;
    settle(conclude(classifyExit(pid, launched, code, signal), pid, { code, signal }));
  });
  return { child, program, ended };
};

const waitForWorkerSpawn = (spawned: SpawnedWorker): Promise<SpawnedWorker> =>
  new Promise<SpawnedWorker>((resolve, reject) => {
    const { child, program, ended } = spawned;
    const onSpawn = () => {
      if (child.pid) spawnedIdentity.set(child, readProcessIdentity(child.pid));
      child.off("error", onError);
      child.on("error", (error) => {
        console.error("[runtime-host] Detached worker process error:", error);
      });
      resolve(spawned);
    };
    const onError = (error: NodeJS.ErrnoException) => {
      child.off("spawn", onSpawn);
      const verdict = classifyLaunchError(error.code);
      void ended.then(({ aotQuarantined }) => {
        reject(
          new WorkerStartFailedError({
            program,
            ending: verdict.ending,
            detail: `${verdict.detail}: ${error.message}`,
            aotQuarantined,
          }),
        );
      });
    };
    child.once("spawn", onSpawn);
    child.once("error", onError);
  });

export const spawnAdoptedWorker = (
  options: LifecycleStartOptions,
  paths: RuntimePaths,
): Effect.Effect<SpawnedWorker, unknown, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.tryPromise({
      try: () => waitForWorkerSpawn(spawnDetachedWorkerProcess(options, paths)),
      catch: (error) => error,
    }),
    ({ child }, exit) => {
      const interrupted =
        Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause);
      if (!interrupted || !child.pid) return Effect.void;
      return Effect.asVoid(
        killWorkerProcess(
          { pid: child.pid, identity: spawnedIdentity.get(child) ?? null },
          750,
          "attach interrupted before the new runtime worker was adopted",
        ),
      );
    },
  );

// Discovery may have removed the stale owner file while the retiring worker still
// holds the OS lock. Probe that lock without publishing the host as a worker.
const workerLockAvailable = (lockFile: string): boolean => {
  const hold = tryHoldKernelLock(lockFile);
  if (!hold) return false;
  try {
    return !readLiveLockOwner(lockFile);
  } finally {
    hold.release();
  }
};

export const monitorWorkerStartup = (
  initial: SpawnedWorker,
  options: LifecycleStartOptions,
  paths: RuntimePaths,
): Effect.Effect<never, unknown, Scope.Scope> =>
  Effect.gen(function* () {
    let spawned = initial;
    let retryMs = 200;
    while (true) {
      const end = yield* Effect.promise(() => spawned.ended);
      if (end.ending !== "contended") {
        return yield* Effect.fail(
          new WorkerStartFailedError({
            program: spawned.program,
            ending: end.ending,
            detail: end.detail,
            aotQuarantined: end.aotQuarantined,
          }),
        );
      }
      // Socket polling keeps its original deadline and can adopt the winner at
      // any time. Only retry a lost race once there is no worker left to adopt.
      do {
        yield* Effect.sleep(retryMs);
      } while (!workerLockAvailable(paths.lockFile));
      spawned = yield* spawnAdoptedWorker(options, paths);
      retryMs = Math.min(retryMs * 2, 1_000);
    }
  });
