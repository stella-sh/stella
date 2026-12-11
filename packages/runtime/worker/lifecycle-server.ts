import { steadyNow } from "@stella/contracts/server-clock";
import { createWriteStream, promises as fsPromises, type WriteStream } from "node:fs";
import {
  type LockOwner,
  readLiveLockOwner,
  releaseOwnerLock,
  tryAcquireOwnerLock,
} from "@stella/node-shared/shared/owner-lock.js";
import { getFileLogger } from "@stella/node-shared/observability/file-logger.js";
import { forkDelayed, type WorkerTimerHandle } from "./effect-runtime.js";
import {
  ensureRuntimeIpcDir,
  resolveRuntimePaths,
  runtimeIpcPathUsesFilesystem,
  type RuntimePaths,
} from "@stella/node-shared/worker/runtime-paths.js";

export type LifecycleServerOptions = {
  stellaAppDir: string;
  idleShutdownMs?: number;
  interruptWork?: () => Promise<void>;
  /** The shutdown that interrupted work was abandoned: let work run again. */
  resumeWork?: () => void;
  shouldKeepAlive?: () => Promise<boolean> | boolean;
  runtimeBuildStamp?: string;
  /** Defer arming the initial idle timer until `armIdleShutdown()` is called (e.g. after transport listen). */
  deferIdleTimer?: boolean;
  onShutdown: (reason: WorkerShutdownReason) => Promise<void> | void;
};

export type WorkerShutdownReason = "idle" | "quit" | "signal" | "restart";

const DEFAULT_IDLE_SHUTDOWN_MS = 10_000;
const RELAUNCH_GRACE_MS = 2 * 60_000;
const INTERRUPT_WORK_TIMEOUT_MS = 4_000;

export class WorkerLifecycleServer {
  readonly paths: RuntimePaths;
  private lockOwner: LockOwner | null = null;
  private logStream: WriteStream | null = null;
  private idleTimer: WorkerTimerHandle | null = null;
  private clientCount = 0;
  private shuttingDown = false;
  private quitRequested = false;
  private workInterrupted = false;
  /** Interrupts in flight: an idle check and a quit can overlap, and work resumes only once none is. */
  private interrupting = 0;
  private interruptInFlight: Promise<void> | null = null;
  private connects = 0;
  /** Bumped by every attach, detach and relaunch notice: an idle check that began under an older one decides nothing. */
  private idleEpoch = 0;
  private evaluating = 0;
  private relaunchGraceUntil = 0;
  private readonly idleShutdownMs: number;

  constructor(private readonly options: LifecycleServerOptions) {
    this.paths = resolveRuntimePaths(options.stellaAppDir);
    this.idleShutdownMs = options.idleShutdownMs ?? DEFAULT_IDLE_SHUTDOWN_MS;
  }

  async start(): Promise<void> {
    await Promise.all([
      fsPromises.mkdir(this.paths.rootDir, { recursive: true }),
      ensureRuntimeIpcDir(this.paths),
      fsPromises.mkdir(this.paths.logDir, { recursive: true }),
    ]);

    const lock = tryAcquireOwnerLock(this.paths.lockFile);
    if (!lock.acquired) {
      throw new Error(
        `Another runtime worker is already running for ${this.options.stellaAppDir} (pid ${lock.holder?.pid ?? "unknown"}, lock at ${this.paths.lockFile}).`,
      );
    }
    this.lockOwner = lock.owner;

    const hostExecutablePath = process.env.STELLA_HOST_EXECUTABLE_PATH;
    await Promise.all([
      fsPromises.writeFile(this.paths.pidFile, String(process.pid), "utf-8"),
      fsPromises.writeFile(
        this.paths.rootMarkerFile,
        `${this.options.stellaAppDir}\n`,
        "utf-8",
      ),
      ...(hostExecutablePath
        ? [
            fsPromises.writeFile(
              this.paths.hostExecutableFile,
              `${hostExecutablePath}\n`,
              "utf-8",
            ),
          ]
        : []),
      this.options.runtimeBuildStamp
        ? fsPromises.writeFile(
            this.paths.buildStampFile,
            `${this.options.runtimeBuildStamp}\n`,
            "utf-8",
          )
        : fsPromises.unlink(this.paths.buildStampFile).catch(() => undefined),
    ]);

    this.logStream = createWriteStream(this.paths.logFile, {
      flags: "a",
      encoding: "utf-8",
    });
    this.logStream.write(
      `\n[${new Date().toISOString()}] worker pid=${process.pid} listening (root=${this.options.stellaAppDir})\n`,
    );
    getFileLogger()?.process("worker.listening", {
      pid: process.pid,
      rootHash: this.paths.rootHash,
      idleShutdownMs: this.idleShutdownMs,
      startupMs: Math.round(process.uptime() * 1000),
    });

    if (!this.options.deferIdleTimer) {
      this.scheduleIdleShutdown();
    }
  }

  armIdleShutdown() {
    if (this.shuttingDown || this.clientCount > 0 || this.idleTimer) return;
    this.scheduleIdleShutdown();
  }

  noteClientConnected() {
    this.clientCount += 1;
    this.connects += 1;
    this.idleEpoch += 1;
    this.quitRequested = false;
    this.relaunchGraceUntil = 0;
    if (this.idleTimer) {
      this.idleTimer.cancel();
      this.idleTimer = null;
    }
    // An app is back before the worker closed: whatever shutdown began is abandoned.
    this.resumeWork();
  }

  noteClientDisconnected() {
    this.clientCount = Math.max(0, this.clientCount - 1);
    this.idleEpoch += 1;
    if (this.clientCount > 0) return;
    if (this.quitRequested) {
      this.idleTimer?.cancel();
      this.idleTimer = null;
      void this.evaluateIdleShutdown();
      return;
    }
    this.scheduleIdleShutdown();
  }

  noteRelaunching() {
    if (this.shuttingDown) return;
    this.quitRequested = false;
    this.idleEpoch += 1;
    this.relaunchGraceUntil = steadyNow() + RELAUNCH_GRACE_MS;
    getFileLogger()?.process("worker.relaunch-announced", { graceMs: RELAUNCH_GRACE_MS });
  }

  async requestQuit(): Promise<void> {
    this.quitRequested = true;
    const startedAt = Date.now();
    await this.interruptWork();
    getFileLogger()?.process("worker.quit-work-interrupted", {
      elapsedMs: Date.now() - startedAt,
    });
  }

  /** Undo an interrupt whose shutdown didn't happen, so the worker's work (Claude Code turns included) isn't left held for a quit. */
  private resumeWork() {
    // One still being interrupted is resumed when that ends (interruptWork), not mid-way.
    if (!this.workInterrupted || this.shuttingDown || this.interrupting > 0) return;
    this.workInterrupted = false;
    getFileLogger()?.process("worker.shutdown-abandoned", {});
    try {
      this.options.resumeWork?.();
    } catch (error) {
      this.logStream?.write(
        `[${new Date().toISOString()}] resuming work failed: ${(error as Error)?.message ?? String(error)}\n`,
      );
    }
  }

  private async interruptWork() {
    const interrupt = this.options.interruptWork;
    if (!interrupt) return;
    if (this.interruptInFlight) {
      await this.interruptInFlight;
      return;
    }
    this.workInterrupted = true;
    this.interrupting += 1;
    const connects = this.connects;
    const run = this.interruptWithin(interrupt);
    this.interruptInFlight = run;
    try {
      await run;
    } finally {
      if (this.interruptInFlight === run) this.interruptInFlight = null;
      this.interrupting -= 1;
    }
    // An app attached while work was being interrupted: the shutdown is off.
    if (this.connects !== connects) this.resumeWork();
  }

  private async interruptWithin(interrupt: () => Promise<void>) {
    let deadline: WorkerTimerHandle | null = null;
    const timedOut = await Promise.race([
      interrupt().then(
        () => false,
        (error: unknown) => {
          this.logStream?.write(
            `[${new Date().toISOString()}] interrupting work failed: ${(error as Error)?.message ?? String(error)}\n`,
          );
          return false;
        },
      ),
      new Promise<boolean>((resolve) => {
        deadline = forkDelayed(INTERRUPT_WORK_TIMEOUT_MS, () => resolve(true));
      }),
    ]);
    (deadline as WorkerTimerHandle | null)?.cancel();
    if (timedOut) {
      this.logStream?.write(
        `[${new Date().toISOString()}] interrupting work exceeded ${INTERRUPT_WORK_TIMEOUT_MS}ms; continuing shutdown\n`,
      );
    }
  }

  private scheduleIdleShutdown() {
    if (this.shuttingDown) return;
    this.idleTimer?.cancel();
    const wait = Math.max(this.idleShutdownMs, this.relaunchGraceUntil - steadyNow());
    this.idleTimer = forkDelayed(wait, () => {
      this.idleTimer = null;
      void this.evaluateIdleShutdown();
    });
  }

  private async evaluateIdleShutdown() {
    if (this.shuttingDown || this.clientCount > 0) return;
    const epoch = this.idleEpoch;
    // Attached, detached or announced since this check began: the newest timer or grace decides, and
    // the work this check interrupted runs again until then (a newer check still running owns it).
    const superseded = () => {
      if (this.idleEpoch === epoch) return false;
      if (this.evaluating === 1) this.resumeWork();
      return true;
    };
    this.evaluating += 1;
    try {
      await this.evaluateIdleShutdownAt(superseded);
    } finally {
      this.evaluating -= 1;
    }
  }

  private async evaluateIdleShutdownAt(superseded: () => boolean) {
    const quit = this.quitRequested;
    if (!quit && this.relaunchGraceUntil > 0) {
      getFileLogger()?.process("worker.relaunch-not-back", { graceMs: RELAUNCH_GRACE_MS });
      this.relaunchGraceUntil = 0;
    }
    await this.interruptWork();
    if (this.shuttingDown || superseded() || this.clientCount > 0) return;
    const keepAlive = await Promise.resolve(
      this.options.shouldKeepAlive?.() ?? false,
    ).catch((error) => {
      this.logStream?.write(
        `[${new Date().toISOString()}] keep-alive check failed: ${(error as Error).message}\n`,
      );
      return true;
    });
    if (this.shuttingDown || superseded() || this.clientCount > 0) return;
    if (keepAlive) {
      this.logStream?.write(
        `[${new Date().toISOString()}] worker has active work; delaying idle shutdown\n`,
      );
      // The worker stays up for now: work runs normally until the next idle check interrupts it again.
      this.resumeWork();
      this.scheduleIdleShutdown();
      return;
    }
    this.logStream?.write(
      quit
        ? `[${new Date().toISOString()}] the app quit; work interrupted, shutting down\n`
        : `[${new Date().toISOString()}] no app attached for ${this.idleShutdownMs}ms; work interrupted, shutting down\n`,
    );
    await this.shutdown(quit ? "quit" : "idle");
  }

  async shutdown(reason: WorkerShutdownReason): Promise<void> {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    getFileLogger()?.process("worker.shutdown", {
      pid: process.pid,
      reason,
    });
    if (this.idleTimer) {
      this.idleTimer.cancel();
      this.idleTimer = null;
    }
    // Seal and pause active work before closing the client RPC server so parked host-handler
    // requests (e.g. requestLlmCredentials) unwind via turn abort instead of failing tasks.
    if (!this.workInterrupted || this.interruptInFlight) {
      await this.interruptWork();
    }
    try {
      await this.options.onShutdown(reason);
    } catch (error) {
      this.logStream?.write(
        `[${new Date().toISOString()}] shutdown handler error: ${(error as Error).message}\n`,
      );
      getFileLogger()?.error("worker.shutdown-handler-error", {
        reason,
        error,
      });
    }
    await this.releaseFiles();
    this.logStream?.end();
    this.logStream = null;
  }

  private async releaseFiles() {
    if (this.lockOwner) {
      releaseOwnerLock(this.paths.lockFile, this.lockOwner);
      this.lockOwner = null;
    }
    await fsPromises.unlink(this.paths.pidFile).catch(() => undefined);
  }
}

export const probeRunningWorkerOwner = async (
  stellaAppDir: string,
): Promise<LockOwner | null> =>
  readLiveLockOwner(resolveRuntimePaths(stellaAppDir).lockFile);

export const probeRunningWorker = async (
  stellaAppDir: string,
): Promise<number | null> =>
  (await probeRunningWorkerOwner(stellaAppDir))?.pid ?? null;

export const removeStaleRuntimeArtifacts = async (
  stellaAppDir: string,
): Promise<void> => {
  const paths = resolveRuntimePaths(stellaAppDir);
  const maybeFilePaths = [
    paths.pidFile,
    paths.lockFile,
    paths.hostExecutableFile,
    paths.buildStampFile,
  ];
  if (runtimeIpcPathUsesFilesystem(paths.socketPath)) {
    maybeFilePaths.push(paths.socketPath);
  }
  if (runtimeIpcPathUsesFilesystem(paths.cliBridgeSocketPath)) {
    maybeFilePaths.push(paths.cliBridgeSocketPath);
  }
  for (const filePath of maybeFilePaths) {
    await fsPromises.unlink(filePath).catch(() => undefined);
  }
};

