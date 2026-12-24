import type { Socket } from "node:net";
import { promises as fsPromises, watch as fsWatch, type FSWatcher } from "node:fs";
import path from "node:path";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import {
  ensureRuntimeIpcDir,
  resolveRuntimePaths,
  runtimeIpcListenUrl,
  runtimeIpcPathUsesFilesystem,
  type RuntimePaths,
} from "@stella/node-shared/worker/runtime-paths.js";
import {
  probeRunningWorker,
  probeRunningWorkerOwner,
  removeStaleRuntimeArtifacts,
} from "../../worker/lifecycle-server.js";
import { ensureRuntimeAuthKey } from "../../worker/runtime-auth.js";
import {
  computeRuntimeBuildStamp,
  RUNTIME_BUILD_STAMP_UNAVAILABLE,
} from "../../worker/runtime-build-stamp.js";
import {
  computeRuntimeSourceStampAsync,
  stellaRootOfWorkerEntry,
} from "../../kernel/shared/runtime-bytecode.js";
import { getFileLogger } from "@stella/node-shared/observability/file-logger.js";
import type { ExpectedRuntimeServerIdentity } from "../../worker/server-identity.js";
import {
  WorkerNotReadyError,
  WorkerProtocolMismatchError,
  WorkerReadyTimeoutError,
} from "./errors.js";
import { acquireHostLock } from "./lock.js";
import { pollWithDeadline } from "./poll.js";
import { connectReadySocket } from "./socket.js";
import { monitorWorkerStartup, spawnAdoptedWorker } from "./spawn.js";
import { findSameRootWorkerPids, killWorkerProcess, stopPids } from "./kill.js";
import {
  defaultLifecycleBudgets,
  type LifecycleBudgets,
  type LifecycleConnection,
  type LifecycleStartOptions,
  type RuntimeSourceChange,
} from "./options.js";

const hostExecutableMatches = (
  paths: RuntimePaths,
  expectedHostExecutablePath?: string,
): Effect.Effect<boolean> =>
  Effect.promise(async () => {
    if (!expectedHostExecutablePath) return true;
    try {
      const raw = await fsPromises.readFile(paths.hostExecutableFile, "utf-8");
      return raw.trim() === expectedHostExecutablePath;
    } catch {
      return false;
    }
  });

const SOCKET_READY_RAMP_MS = [5, 10, 20, 50] as const;

/**
 * Whether a live worker runs other runtime sources than the checkout has now: the stamp it reports (written when it
 * started and again after a hot swap) against the checkout's, the same comparison as the worker's own staleness check.
 * A worker left from another version (a take-back, a hand-made reset, an update whose restart is still owed) must not
 * serve this host as if it ran the checkout's code. Unknown on either side is no change.
 */
const runtimeSourceChange = (
  options: LifecycleStartOptions,
  paths: RuntimePaths,
  pid: number,
): Effect.Effect<RuntimeSourceChange | null> =>
  Effect.promise(async () => {
    let workerStamp = "";
    try {
      workerStamp = (await fsPromises.readFile(paths.buildStampFile, "utf-8")).trim();
    } catch {
      return null;
    }
    if (!workerStamp) return null;
    try {
      const led = JSON.parse(await fsPromises.readFile(paths.leadStampFile, "utf-8")) as { pid?: unknown; stamp?: unknown };
      if (led.pid === pid && typeof led.stamp === "string" && led.stamp) workerStamp = led.stamp;
    } catch {
      // No host is replacing this worker: it reports its own stamp.
    }
    try {
      const root = stellaRootOfWorkerEntry(options.workerEntryPath);
      const checkoutStamp = root
        ? (options.sourceStamp ?? (await computeRuntimeSourceStampAsync(root))).slice(0, 32)
        : computeRuntimeBuildStamp(options.workerEntryPath);
      if (checkoutStamp === RUNTIME_BUILD_STAMP_UNAVAILABLE || checkoutStamp === workerStamp) return null;
      return { workerStamp, checkoutStamp };
    } catch {
      return null;
    }
  });

/**
 * This host replaces the worker on older sources itself, letting its tasks go on between tries. The worker looks at its
 * stamp shortly after a host attaches, and one that sees other sources asks itself to restart every second from then
 * on, holding its tasks' new steps nearly all the time (workers up to release 142 do). So the checkout's stamp goes
 * where it looks, before attaching, and the one it really runs beside it, for a host that attaches after this one.
 */
export const leadWorkerChange = async (paths: RuntimePaths, pid: number, change: RuntimeSourceChange): Promise<void> => {
  try {
    await fsPromises.writeFile(paths.leadStampFile, JSON.stringify({ pid, stamp: change.workerStamp }), "utf-8");
    await fsPromises.writeFile(paths.buildStampFile, `${change.checkoutStamp}\n`, "utf-8");
  } catch (error) {
    getFileLogger()?.process("host.worker-lead-failed", { pid, error: error instanceof Error ? error.message.slice(0, 200) : String(error) });
  }
};

const acquireIpcDirWake = (
  paths: RuntimePaths,
): Effect.Effect<
  {
    readonly markAttempt: () => number;
    readonly waitForEventOrDelay: (sinceSeq: number, delayMs: number) => Effect.Effect<void>;
  } | null,
  never,
  Scope.Scope
> =>
  !runtimeIpcPathUsesFilesystem(paths.socketPath)
    ? Effect.succeed(null)
    : Effect.acquireRelease(
        Effect.sync(() => {
          const socketName = path.basename(paths.socketPath);
          let seq = 0;
          let waiter: Deferred.Deferred<void> | null = null;
          const notify = () => {
            seq += 1;
            const current = waiter;
            waiter = null;
            if (current) Deferred.doneUnsafe(current, Effect.void);
          };
          let watcher: FSWatcher | null = null;
          try {
            watcher = fsWatch(paths.ipcDir, (_eventType, filename) => {
              if (!filename || filename === socketName) {
                notify();
              }
            });
            watcher.on("error", () => undefined);
          } catch {
            watcher = null;
          }
          return {
            watcher,
            markAttempt: () => seq,
            waitForEventOrDelay: (sinceSeq: number, delayMs: number): Effect.Effect<void> =>
              Effect.suspend(() => {
                if (seq !== sinceSeq) return Effect.void;
                const d = Deferred.makeUnsafe<void>();
                waiter = d;
                return Effect.raceFirst(Deferred.await(d), Effect.sleep(delayMs)).pipe(
                  Effect.ensuring(
                    Effect.sync(() => {
                      if (waiter === d) waiter = null;
                    }),
                  ),
                  Effect.asVoid,
                );
              }),
          };
        }),
        (handle) =>
          Effect.sync(() => {
            try {
              handle.watcher?.close();
            } catch {
            }
          }),
      ).pipe(
        Effect.map((handle) => (handle.watcher ? handle : null)),
      );

export const pollForWorkerReady = (
  paths: RuntimePaths,
  authKey: Buffer,
  timeoutMs: number,
  budgets: LifecycleBudgets,
  expectedProtocolVersion?: string,
  expectedIdentity?: ExpectedRuntimeServerIdentity,
  onReadyIdentity?: (identity: LifecycleConnection["identity"]) => void,
): Effect.Effect<
  Socket,
  WorkerProtocolMismatchError | WorkerReadyTimeoutError,
  Scope.Scope
> =>
  Effect.gen(function* () {
    const dirWake = yield* acquireIpcDirWake(paths);
    let lastAttemptSeq = 0;
    const ramp =
      budgets.startPollIntervalMs < 50
        ? [budgets.startPollIntervalMs]
        : SOCKET_READY_RAMP_MS;
    return yield* pollWithDeadline({
      timeoutMs,
      intervalMs: budgets.startPollIntervalMs,
      intervalsMs: ramp,
      ...(dirWake
        ? {
            waitNext: (delayMs) =>
              dirWake.waitForEventOrDelay(lastAttemptSeq, delayMs),
          }
        : {}),
      attempt: Effect.suspend(() => {
        if (dirWake) lastAttemptSeq = dirWake.markAttempt();
        return connectReadySocket(
          paths.socketPath,
          budgets.socketConnectTimeoutMs,
          authKey,
          expectedProtocolVersion,
          expectedIdentity,
        );
      }).pipe(
        Effect.flatMap(
          (
            result,
          ): Effect.Effect<
            Socket,
            WorkerNotReadyError | WorkerProtocolMismatchError
          > =>
            result.status === "ready"
              ? Effect.sync(() => {
                  onReadyIdentity?.(result.identity);
                  return result.socket;
                })
              : result.status === "version-mismatch" ||
                  result.status === "identity-mismatch"
                ? Effect.fail(
                    new WorkerProtocolMismatchError({
                      socketPath: paths.socketPath,
                    }),
                  )
                : Effect.fail(
                    new WorkerNotReadyError({ socketPath: paths.socketPath }),
                  ),
        ),
      ),
      retryWhile: (error) => error instanceof WorkerNotReadyError,
      onDeadline: () =>
        new WorkerReadyTimeoutError({ socketPath: paths.socketPath }),
    }).pipe(
      Effect.mapError((error) =>
        error instanceof WorkerNotReadyError
          ? new WorkerReadyTimeoutError({ socketPath: paths.socketPath })
          : error,
      ),
    );
  });

const expectedIdentityFor = (
  options: LifecycleStartOptions,
  paths: RuntimePaths,
  pid: number | undefined,
): ExpectedRuntimeServerIdentity | undefined =>
  options.verifyIdentity
    ? {
        rootHash: paths.rootHash,
        ...(pid != null ? { pid } : {}),
        launchEnv: options.verifyIdentity.launchEnv,
      }
    : undefined;

const stopRunningWorkerForRestart = (
  stellaAppDir: string,
): Effect.Effect<void> => Effect.asVoid(stopRunningWorkerEffect(stellaAppDir));

const discoverExistingWorker = (
  options: LifecycleStartOptions,
  paths: RuntimePaths,
  authKey: Buffer,
  budgets: LifecycleBudgets,
): Effect.Effect<LifecycleConnection | null, Error, Scope.Scope> =>
  Effect.gen(function* () {
    const existingPid = yield* Effect.promise(() =>
      probeRunningWorker(options.stellaAppDir),
    );
    if (existingPid == null) {
      yield* Effect.promise(() =>
        removeStaleRuntimeArtifacts(options.stellaAppDir),
      );
      return null;
    }
    if (options.freshOnly) return yield* Effect.fail(new Error("Another worker owns the runtime."));
    const executableMatches = yield* hostExecutableMatches(
      paths,
      options.hostExecutablePath,
    );
    if (!executableMatches) {
      console.warn(
        `[runtime-host] Existing worker executable mismatch; restarting detached worker (pid=${existingPid}). In-flight work cannot be preserved across host bundle changes.`,
      );
      yield* stopRunningWorkerForRestart(options.stellaAppDir);
      yield* Effect.promise(() =>
        removeStaleRuntimeArtifacts(options.stellaAppDir),
      );
      return null;
    }
    const expectedIdentity = expectedIdentityFor(options, paths, existingPid);
    const ready = yield* connectReadySocket(
      paths.socketPath,
      budgets.socketConnectTimeoutMs,
      authKey,
      options.expectedProtocolVersion,
      expectedIdentity,
    );
    if (ready.status === "ready") {
      const sourceChanged = yield* runtimeSourceChange(options, paths, existingPid);
      return {
        socket: ready.socket,
        pid: existingPid,
        paths,
        spawned: false,
        ...(expectedIdentity ? { identity: ready.identity } : {}),
        ...(sourceChanged ? { sourceChanged } : {}),
      };
    }
    if (ready.status === "identity-mismatch") {
      console.warn(
        `[runtime-host] Existing runtime failed the identity handshake (${ready.mismatch}); restarting detached worker (pid=${existingPid}).`,
      );
      getFileLogger()?.process("host.runtime-identity-mismatch", {
        pid: existingPid,
        mismatch: ready.mismatch,
        serverId: ready.identity?.serverId ?? null,
        reportedPid: ready.identity?.pid ?? null,
      });
      yield* stopRunningWorkerForRestart(options.stellaAppDir);
      const survivors = yield* Effect.promise(() =>
        findSameRootWorkerPids(options.workerEntryPath, options.stellaAppDir, runtimeIpcListenUrl(paths.socketPath)),
      );
      if (survivors.length > 0) {
        yield* stopPids(survivors, "runtime worker failed the identity handshake");
      }
      yield* Effect.promise(() =>
        removeStaleRuntimeArtifacts(options.stellaAppDir),
      );
      return null;
    }
    if (ready.status === "version-mismatch") {
      console.warn(
        `[runtime-host] Existing worker protocol mismatch; restarting detached worker (pid=${existingPid}). In-flight work cannot be preserved across protocol changes.`,
      );
      yield* stopRunningWorkerForRestart(options.stellaAppDir);
      yield* Effect.promise(() =>
        removeStaleRuntimeArtifacts(options.stellaAppDir),
      );
      return null;
    }
    let retryIdentity: LifecycleConnection["identity"] = null;
    const retry = yield* pollForWorkerReady(
      paths,
      authKey,
      budgets.staleRetryTimeoutMs,
      budgets,
      options.expectedProtocolVersion,
      expectedIdentity,
      (identity) => {
        retryIdentity = identity;
      },
    ).pipe(Effect.catch(() => Effect.succeed(null)));
    if (retry) {
      const sourceChanged = yield* runtimeSourceChange(options, paths, existingPid);
      return {
        socket: retry,
        pid: existingPid,
        paths,
        spawned: false,
        ...(expectedIdentity ? { identity: retryIdentity } : {}),
        ...(sourceChanged ? { sourceChanged } : {}),
      };
    }
    // Truly stale; only reap processes whose command line still matches
    // this Stella root. A pidfile can outlive the original worker, and
    // the OS may have reused that pid for an unrelated process.
    const orphanPids = yield* Effect.promise(() =>
      findSameRootWorkerPids(options.workerEntryPath, options.stellaAppDir, runtimeIpcListenUrl(paths.socketPath)),
    );
    if (!orphanPids.some((orphan) => orphan.pid === existingPid)) {
      console.warn(
        `[runtime-host] Stale runtime pidfile pointed at pid ${existingPid}, but that pid no longer matches this worker root; leaving the process alone.`,
      );
    }
    if (orphanPids.length > 0) {
      console.warn(
        `[runtime-host] Reaping ${orphanPids.length} stale runtime worker(s) for ${options.stellaAppDir} before spawning a fresh worker.`,
      );
      yield* stopPids(orphanPids, "stale runtime worker of this Stella root");
    }
    yield* Effect.promise(() =>
      removeStaleRuntimeArtifacts(options.stellaAppDir),
    );
    return null;
  });

export const startOrAttachWorkerEffect = (
  options: LifecycleStartOptions,
  budgets: LifecycleBudgets = defaultLifecycleBudgets,
): Effect.Effect<LifecycleConnection, unknown, Scope.Scope> =>
  Effect.gen(function* () {
    const paths = resolveRuntimePaths(options.stellaAppDir);
    const authKey = yield* Effect.promise(async () => {
      await Promise.all([
        fsPromises.mkdir(paths.rootDir, { recursive: true }),
        ensureRuntimeIpcDir(paths),
      ]);
      return await ensureRuntimeAuthKey(paths.authKeyFile);
    });
    const hostLockFile = `${paths.lockFile}.host`;
    yield* acquireHostLock(hostLockFile, budgets.hostLockTimeoutMs);

    const existing = yield* discoverExistingWorker(options, paths, authKey, budgets);
    if (existing) {
      return existing;
    }

    if (options.beforeSpawn && !options.freshOnly) yield* Effect.promise(options.beforeSpawn);
    const spawned = yield* spawnAdoptedWorker(options, paths);
    const expectedIdentity = expectedIdentityFor(options, paths, undefined);
    let spawnedIdentity = null as LifecycleConnection["identity"];
    const socket = yield* Effect.raceFirst(
      pollForWorkerReady(
        paths,
        authKey,
        budgets.startTimeoutMs,
        budgets,
        options.expectedProtocolVersion,
        expectedIdentity,
        (identity) => {
          spawnedIdentity = identity;
        },
      ),
      monitorWorkerStartup(spawned, options, paths),
    );
    const newPid =
      spawnedIdentity?.pid ??
      (yield* Effect.promise(() => probeRunningWorker(options.stellaAppDir))) ??
      0;
    return {
      socket,
      pid: newPid,
      paths,
      spawned: true,
      ...(expectedIdentity ? { identity: spawnedIdentity } : {}),
    };
  });

export const stopRunningWorkerEffect = (
  stellaAppDir: string,
  options?: { graceMs?: number; workerCommandTags?: readonly string[] },
): Effect.Effect<{ stopped: boolean; pid: number | null }> =>
  Effect.gen(function* () {
    const owner = yield* Effect.promise(() =>
      probeRunningWorkerOwner(stellaAppDir),
    );
    if (owner == null) return { stopped: false, pid: null };
    const pid = owner.pid;
    const startedAt = Date.now();
    const result = yield* killWorkerProcess(
      {
        pid,
        identity: owner.identity,
        ...(owner.identity === null && options?.workerCommandTags
          ? { commandIncludes: options.workerCommandTags }
          : {}),
      },
      options?.graceMs ?? 1_500,
      "stopping the runtime worker for a restart",
    );
    getFileLogger()?.process("worker.kill-latency", {
      pid,
      ms: Date.now() - startedAt,
      escalatedToSigkill: result.escalatedToSigkill,
      stopped: result.stopped,
    });
    return { stopped: result.stopped, pid };
  });
