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
import { readProcessIdentity } from "@stella/node-shared/shared/process-identity.js";
import { markRuntimeAotFailed, RUNTIME_AOT_STAMP_ENV } from "../../kernel/shared/runtime-aot.js";
import { WORKER_EXIT } from "../../worker/exit-codes.js";
import { WorkerStartFailedError } from "./errors.js";
import type { LifecycleStartOptions } from "./options.js";

/** How long after its spawn an AOT worker's failure counts as failing to start. */
const AOT_START_GRACE_MS = 30_000;

/** Signals a process gets for its own fault (bad instruction or memory access, abort, trap), not to stop it. */
const CRASH_SIGNALS: ReadonlySet<string> = new Set([
  "SIGSEGV",
  "SIGBUS",
  "SIGILL",
  "SIGFPE",
  "SIGABRT",
  "SIGTRAP",
  "SIGSYS",
]);

/** Launch errors that say this computer is short of something for now, not that the program can't run. */
const TRANSIENT_LAUNCH_ERRORS: ReadonlySet<string> = new Set([
  "EAGAIN",
  "EMFILE",
  "ENFILE",
  "ENOMEM",
  "ETXTBSY",
  "EBUSY",
  "EINTR",
]);

/**
 * How a spawned worker ended:
 *   - `failed`: by its own fault: a crash signal, a non-zero exit, or a
 *     program that can't be run (missing, not executable, wrong format).
 *   - `unavailable`: it could not be launched for want of resources.
 *   - `contended`: another worker of this root holds its lock or socket and
 *     serves instead (`WORKER_EXIT.contended`).
 *   - `stopped`: it was stopped (by this host, or by a signal such as SIGTERM
 *     or SIGKILL from elsewhere: shutdown, the OOM killer), or exited cleanly.
 * Only `failed` says anything about the build it ran.
 */
export type WorkerEnding = "failed" | "unavailable" | "contended" | "stopped";

export type WorkerEnd = {
  readonly ending: WorkerEnding;
  readonly detail: string;
  /** It ran an AOT build, which is now marked failed for this tree. */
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
  /** The program started: the AOT executable or Bun. */
  readonly program: string;
  /** Settles once, when the worker exits or fails to launch. */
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
  // An AOT build whose worker fails on its own while starting is not tried
  // again for this tree: the next spawn runs the bytecode build or the
  // source. A stop, a lack of resources or another worker holding this
  // root's lock or socket says nothing about the build.
  const conclude = (verdict: Verdict, pid: number | undefined, fields: Record<string, unknown>): WorkerEnd => {
    const aotQuarantined =
      Boolean(aot) && verdict.ending === "failed" && Date.now() - spawnedAt < AOT_START_GRACE_MS;
    if (aot && aotQuarantined) markRuntimeAotFailed(options.stellaAppDir, aot.stamp, verdict.detail);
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
    const found = process.platform !== "win32" && existsSync(BASH) ? onPath(program) : null;
    const [command, commandArgs] = found
      ? [BASH, ["-c", CLOSE_INHERITED_THEN_EXEC, "stella-runtime", found, ...args]]
      : [program, args];
    child = spawn(command, commandArgs, {
      detached: process.platform !== "win32",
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
      // spawnDetachedWorkerProcess's own listener ran first and settled `ended`.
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

/**
 * Fails when the spawned worker ends before it is ready, except when another
 * worker of this root holds the lock or socket: that one becomes ready, so
 * this never settles and the ready poll carries on.
 */
export const failWhenWorkerEndsEarly = (
  spawned: SpawnedWorker,
): Effect.Effect<never, WorkerStartFailedError> =>
  Effect.promise(() => spawned.ended).pipe(
    Effect.flatMap((end) =>
      end.ending === "contended"
        ? Effect.never
        : Effect.fail(
            new WorkerStartFailedError({
              program: spawned.program,
              ending: end.ending,
              detail: end.detail,
              aotQuarantined: end.aotQuarantined,
            }),
          ),
    ),
  );
