import { steadyNow } from "@stella/contracts/server-clock";
import path from "node:path";
import { isPrebuiltReleaseDir, resolveSourceAppDir } from "@stella/node-shared/shared/prebuilt-release.js";
import { UPDATE_LONG_WAIT_MS, UPDATE_SETTLE_MS, UPDATE_STEP_GRACE_MS } from "../worker/update-boundary.js";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type { Socket } from "node:net";
import { attachJsonRpcPeerToStreams } from "@stella/contracts/protocol/jsonl";
import { RPC_ERROR_CODES } from "@stella/contracts/protocol";
import {
  RpcError,
  createRuntimeUnavailableError,
  isRuntimeUnavailableError,
  type JsonRpcPeer,
} from "@stella/contracts/protocol/rpc-peer";
import {
  RUNTIME_CLIENT_METHODS,
  STELLA_RUNTIME_CLIENT_PROTOCOL_VERSION,
  type RuntimeClientAttachParams,
} from "@stella/contracts/protocol/runtime-client";
import {
  resolveRuntimeWorkerEntryAsync,
} from "../kernel/shared/runtime-paths.js";
import { pruneRuntimeAotExecutables } from "../kernel/shared/runtime-aot.js";
import { requestRuntimeBytecodeBuild } from "./runtime-bytecode-build.js";
import { resolveBunBinaryPath } from "./lifecycle/spawn.js";
import {
  isRuntimeHostHandler,
  RUNTIME_ATTACHMENT_STALE,
  RUNTIME_HOST_CALLS,
  RUNTIME_SERVER_MISMATCH,
  RUNTIME_STAGE,
  RUNTIME_UPDATE,
  type RuntimeUpdateRequest,
  type RuntimeUpdateResult,
  type FencedRuntimeAttachResult,
  type FencedRuntimeCallParams,
  type FencedRuntimeEventParams,
  type FencedRuntimeHostHandlerParams,
  type RuntimeAttachFence,
  type RuntimeHostCall,
  type RuntimeHostHandler,
} from "./client-protocol.js";
import { isRepeatableCall, OpenCalls } from "./open-calls.js";
import { readRuntimeLaunchEnv } from "../worker/server-identity.js";
import {
  probeRunningWorker,
} from "../worker/lifecycle-server.js";
import * as Effect from "effect/Effect";
import {
  forkDelayed,
  runHostEffect,
  type HostTimerHandle,
} from "./effect-runtime.js";
import { startOrAttachWorker } from "./lifecycle.js";
import { leadWorkerChange, stopRunningWorkerEffect } from "./lifecycle/attach.js";
import { WorkerStartFailedError } from "./lifecycle/errors.js";
import { getFileLogger } from "@stella/node-shared/observability/file-logger.js";
import type { RuntimeConfigureParams } from "@stella/contracts/protocol";
import type {
  HeldSocketOp,
  RuntimeSleepAnswer,
  RuntimeSleepRequest,
  RuntimeSleepResume,
  RuntimeSleepTicket,
} from "@stella/contracts/protocol/runtime-client";
import { forgetCarriedValuesBefore } from "../kernel/shared/entered-values.js";
import { runtimeSleepEnabled } from "../kernel/shared/runtime-sleep-env.js";
import { runtimeSleepRecord, type CarriedPresenceSocket, type RuntimeSleepRecord, type RuntimeTarget } from "./presence-keeper.js";
import { registerHibernateHold, takeHibernateCarry } from "@stella/node-shared/shared/hibernate-holds.js";
import { dropLentAiFront, lentAiFrontFor, type LentAiFront } from "./lent-ai-front.js";
import { wakeOnDriveChange } from "./drive-wake.js";

export type RemoteRuntimeHostOptions = {
  initializeParams: RuntimeClientAttachParams["initializeParams"];
  hostHandlers: Partial<
    Record<RuntimeHostHandler, (...args: never[]) => unknown>
  >;
  disableLocalScheduler?: boolean;
  workerEntryPath?: string;
  bunBinaryPath?: string;
  /** A host swapped in during an update: a worker on other runtime sources is the update's to bring over (hot swap or
   * restart), so attaching leaves it as it is instead of restarting it. */
  keepsChangedRuntime?: boolean;
  /** Runs when no runtime is alive and one is about to be started. */
  beforeRuntimeStarts?: () => Promise<void>;
};

export type RuntimeActivation =
  | { status: "active"; stamp: string; pid: number }
  | { status: "busy" }
  | { status: "failed"; detail: string };

type Connection = {
  runtimeDir: string;
  buildStamp: string | null;
  peer: JsonRpcPeer;
  dispose: () => void;
  pid: number;
  attachmentId: string;
  serverId: string | null;
  retired: boolean;
};

const SERVER_MISMATCH_RETRIES = 2;

const FENCE_LOG_WINDOW_MS = 10_000;

const RUNTIME_EXIT_TIMEOUT_MS = 15_000;
const RELAUNCH_ANNOUNCE_TIMEOUT_MS = 1_000;

const RECONNECT_DELAYS_MS = [100, 250, 500, 1_000, 2_000, 5_000];
const EXIT_POLL_DELAYS_MS = [5, 10, 20, 50];
const LATE_SHUTDOWN_RPC_TIMEOUT_MS = 1_000;
const RESTART_SHUTDOWN_RPC_TIMEOUT_MS = 5_000;
const UPDATE_SETTLE_STEP_MS = 50;
const REAP_POLL_MS = 5;
const SLEEP_COMMIT_TIMEOUT_MS = 15_000;
const WAKE_SLICE_MS = 60_000;
const WAKE_EARLY_MS = 1_000;

type RuntimeHibernateCarry = {
  target?: RuntimeTarget;
  asleep: RuntimeSleepTicket;
  health: Record<string, unknown> | null;
  healthCheck: unknown;
  sockets: CarriedPresenceSocket[];
  lentFront: ReturnType<LentAiFront["hibernateState"]>;
  zone: string | null;
};

const zoneKey = (): string => {
  let zone = "";
  try {
    zone = Intl.DateTimeFormat().resolvedOptions().timeZone ?? "";
  } catch {
  }
  return `${zone}|${new Date().getTimezoneOffset()}`;
};

const sameConfig = (a: RuntimeConfigureParams, b: RuntimeConfigureParams): boolean => {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    if (a[key as keyof RuntimeConfigureParams] !== b[key as keyof RuntimeConfigureParams]) return false;
  }
  return true;
};

/** How long a host waits for a reused worker that runs other runtime sources to restart before using it anyway (it
 * still restarts, after the reply it is giving). */
const SOURCE_CHANGED_RESTART_WAIT_MS = 15_000;
const SOURCE_CHANGED_CALL_TIMEOUT_MS = 5_000;
/** How long the tasks go on after running calls refused a try: a try holds their new steps. */
const BRING_OVER_AGAIN_MS = 45_000;
/** The same after a refusal that held nothing (a reply being written, a sign-in). */
const BRING_OVER_SOON_MS = 5_000;

const NOT_ADMITTED_RETRIES = 3;
const NOT_ADMITTED_WAIT_MS = 20_000;
const NOT_ADMITTED_ATTACH_RETRIES = 100;
const NOT_ADMITTED_ATTACH_DELAY_MS = 100;

const isNotAdmitted = (error: unknown): boolean =>
  isRuntimeUnavailableError(error) &&
  typeof error.data === "object" &&
  error.data !== null &&
  (error.data as { notAdmitted?: unknown }).notAdmitted === true;

const waitForPeerClosed = async (peer: { isClosed(): boolean }, budgetMs: number): Promise<void> => {
  const until = performance.now() + budgetMs;
  while (!peer.isClosed() && performance.now() < until) {
    await new Promise<void>((resolve) => {
      forkDelayed(25, resolve);
    });
  }
};

type PendingSleep = {
  connection: Connection;
  ticket: RuntimeSleepTicket;
  gate: Promise<void>;
  release: () => void;
  deadline: HostTimerHandle;
};

const awaitWithinBudget = <T>(
  promise: Promise<T>,
  budgetMs: number,
): Promise<{ timedOut: true } | { timedOut: false; value: T }> => {
  if (budgetMs <= 0) {
    void promise.catch(() => undefined);
    return Promise.resolve({ timedOut: true });
  }
  return new Promise((resolve) => {
    let settled = false;
    const timer = forkDelayed(budgetMs, () => {
      if (settled) return;
      settled = true;
      resolve({ timedOut: true });
    });
    void promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        timer.cancel();
        resolve({ timedOut: false, value });
      },
      () => {
        if (settled) return;
        settled = true;
        timer.cancel();
        resolve({ timedOut: true });
      },
    );
  });
};

type RuntimeHostCalls = {
  [K in RuntimeHostCall]: (...args: any[]) => Promise<any>;
};

export interface RemoteRuntimeHost extends RuntimeHostCalls {}

export class RemoteRuntimeHost {
  private readonly events = new EventEmitter();
  private connection: Connection | null = null;
  private connecting: Promise<Connection> | null = null;
  /** Set while a busy worker on older sources is asked to go and calls that can be asked again wait for its answer. */
  private bringingOver: Promise<unknown> | null = null;
  private started = false;
  private stopped = false;
  private stopping = false;
  private connectEpoch = 0;
  private pendingAttachSocket: Socket | null = null;
  private stopShutdownMode: { quit: boolean } | null = null;
  private stopComingBack = false;

  private shutdownParams(quit: boolean): Record<string, unknown> {
    return quit ? { mode: "quit", ...(this.stopComingBack ? { comingBack: true } : {}) } : {};
  }
  private reconnectTimer: HostTimerHandle | null = null;
  private reconnectAttempt = 0;
  private readonly sleepEnabled = runtimeSleepEnabled(process.env);
  private readonly sleepRecord: RuntimeSleepRecord;
  private readonly launch: RuntimeTarget;
  private controlRoot: string;
  private activation: Promise<void> | null = null;
  private readonly lentFront: LentAiFront | null;
  private sleepPhase: "awake" | "pending" | "asleep" = "awake";
  private pendingSleep: PendingSleep | null = null;
  private wakeTimer: HostTimerHandle | null = null;
  private wakeResume: RuntimeSleepResume | undefined;
  private stopDriveWake: (() => void) | null = null;
  private waking: { reason: string; startedAt: number } | null = null;
  private configSnapshot: RuntimeConfigureParams = {};
  private readonly openCalls = new OpenCalls();
  private readonly fenceLogAt = new Map<string, number>();
  private readonly chatWatches = new Map<string, number>();
  private fenceDrops = 0;

  private releaseHibernateHold: (() => void) | null = null;

  constructor(private readonly options: RemoteRuntimeHostOptions) {
    const dir = options.initializeParams.stellaAppDir;
    this.launch = { dir, sourceDir: resolveSourceAppDir(dir) };
    this.controlRoot = this.launch.sourceDir;
    this.sleepRecord = runtimeSleepRecord(dir);
    this.lentFront = this.sleepEnabled ? lentAiFrontFor(options.initializeParams.stellaAppDir) : null;
    this.adoptHibernateCarry();
    this.releaseHibernateHold = registerHibernateHold({
      key: `runtime:${options.initializeParams.stellaAppDir}`,
      blocker: () => this.hibernateBlocker(),
      wakeAt: () => {
        const asleep = this.sleepRecord.asleep;
        if (!asleep) return null;
        const zoneCheck = asleep.zoneSensitive ? Date.now() + 60 * 60_000 : null;
        const due = asleep.wakeAt === null ? null : asleep.wakeAt - WAKE_EARLY_MS;
        return due === null ? zoneCheck : zoneCheck === null ? due : Math.min(due, zoneCheck);
      },
      carry: () => this.hibernateCarry(),
    });
    this.events.setMaxListeners(0);
    for (const method of RUNTIME_HOST_CALLS) {
      this[method] = (...args: unknown[]) => this.call(method, args);
    }
  }

  on(eventName: string, listener: (payload: any) => void): () => void {
    this.events.on(eventName, listener);
    return () => {
      this.events.removeListener(eventName, listener);
    };
  }

  private hibernateBlocker(): string | null {
    if (!this.sleepEnabled) return "runtime-sleep-off";
    if (!this.started || this.stopped || this.stopping) return "stopped";
    if (this.activation) return "runtime-update";
    if (!this.sleepRecord.asleep) return "worker-awake";
    if (this.waking || this.openCalls.size > 0) return "waking";
    if (this.sleepRecord.keeper.pendingEvents > 0) return "presence-pending";
    return null;
  }

  private zoneAtSleep: string | null = null;

  private hibernateCarry(): RuntimeHibernateCarry | undefined {
    const asleep = this.sleepRecord.asleep;
    if (!asleep) return undefined;
    return {
      asleep,
      ...(this.sleepRecord.target ? { target: this.sleepRecord.target } : {}),
      health: this.sleepRecord.health,
      healthCheck: this.sleepRecord.healthCheck,
      sockets: this.sleepRecord.keeper.carryForHibernate(),
      lentFront: this.lentFront?.hibernateState() ?? null,
      zone: this.zoneAtSleep,
    };
  }

  private adoptHibernateCarry(): void {
    const carry = takeHibernateCarry(`runtime:${this.options.initializeParams.stellaAppDir}`) as RuntimeHibernateCarry | undefined;
    if (!carry?.asleep || !this.sleepEnabled) return;
    if (carry.target) this.sleepRecord.target = carry.target;
    this.sleepRecord.asleep = carry.asleep;
    this.sleepRecord.health = carry.health;
    this.sleepRecord.healthCheck = carry.healthCheck;
    this.sleepRecord.keeper.adoptCarried(carry.sockets);
    if (carry.lentFront) this.lentFront?.restoreFromHibernate(carry.lentFront);
    this.zoneAtSleep = carry.zone ?? null;
  }

  async start(): Promise<void> {
    this.connectEpoch += 1;
    this.started = true;
    this.stopped = false;
    this.stopping = false;
    this.stopShutdownMode = null;
    if (!this.sleepEnabled && (this.sleepRecord.keeper.heldIds.length > 0 || this.sleepRecord.asleep)) {
      this.sleepRecord.asleep = null;
      this.sleepRecord.keeper.closeAll("presence_holder_changed");
    }
    if (!this.sleepEnabled) dropLentAiFront(this.options.initializeParams.stellaAppDir);
    this.lentFront?.setWaker((reason) => this.wake(reason));
    const asleep = this.sleepEnabled ? this.sleepRecord.asleep : null;
    if (asleep && !this.connection) {
      this.enterAsleep(asleep, "adopted");
      return;
    }
    // Earlier release slots used their own key. Adopt that worker, never a second owner of the same data.
    if (this.controlRoot !== this.launch.dir && await probeRunningWorker(this.launch.dir)) {
      this.controlRoot = this.launch.dir;
    }
    await this.ensureConnected();
  }

  async stop(
    options: {
      shutdownRuntime?: boolean;
      quit?: boolean;
      relaunching?: boolean;
      comingBack?: boolean;
      exitTimeoutMs?: number;
    } = {},
  ): Promise<void> {
    this.stopComingBack = options.comingBack === true;
    this.releaseHibernateHold?.();
    this.releaseHibernateHold = null;
    this.resolvePendingSleep("cancelled");
    if (options.shutdownRuntime) dropLentAiFront(this.options.initializeParams.stellaAppDir);
    else this.lentFront?.setWaker(null);
    this.wakeTimer?.cancel();
    this.wakeTimer = null;
    this.stopDriveWake?.();
    this.stopDriveWake = null;
    if (this.sleepPhase === "asleep") {
      this.sleepRecord.keeper.setSink(null);
      if (options.shutdownRuntime) {
        this.sleepRecord.asleep = null;
        this.sleepRecord.keeper.closeAll("desktop_stopped");
      }
    } else if (options.shutdownRuntime) {
      this.sleepRecord.keeper.closeAll("desktop_stopped");
    } else {
      this.sleepRecord.keeper.setSink(null);
    }
    this.sleepPhase = "awake";
    const totalBudgetMs = Math.max(0, options.exitTimeoutMs ?? RUNTIME_EXIT_TIMEOUT_MS);
    const deadline = performance.now() + totalBudgetMs;
    const remainingMs = () => Math.max(0, deadline - performance.now());

    this.stopping = true;
    this.stopped = true;
    this.connectEpoch += 1;
    const stopEpoch = this.connectEpoch;
    this.stopShutdownMode = options.shutdownRuntime
      ? { quit: options.quit === true }
      : null;
    this.reconnectTimer?.cancel();
    this.reconnectTimer = null;
    let shutdownRequested = false;
    let timedOutConnecting = false;
    const pendingConnect = this.connecting;
    try {
      if (!this.connection && pendingConnect && options.shutdownRuntime) {
        const connectBudgetMs = Math.min(
          remainingMs(),
          Math.max(50, Math.floor(totalBudgetMs * 0.6)),
        );
        const settled = await awaitWithinBudget(
          pendingConnect.catch(() => null),
          connectBudgetMs,
        );
        if (!settled.timedOut && settled.value && !settled.value.peer.isClosed()) {
          const late = settled.value;
          const rpcTimeoutMs = Math.max(1, Math.floor(remainingMs()));
          await late.peer
            .request(
              RUNTIME_CLIENT_METHODS.SHUTDOWN,
              this.shutdownParams(options.quit === true),
              { timeoutMs: rpcTimeoutMs },
            )
            .catch(() => undefined);
          late.retired = true;
          late.dispose();
          shutdownRequested = true;
        } else if (settled.timedOut) {
          timedOutConnecting = true;
          try {
            this.pendingAttachSocket?.destroy();
          } catch {
          }
          this.pendingAttachSocket = null;
        }
      } else if (!this.connection && pendingConnect && !options.shutdownRuntime) {
        try {
          this.pendingAttachSocket?.destroy();
        } catch {
        }
        this.pendingAttachSocket = null;
      }
      if (!shutdownRequested && options.shutdownRuntime) {
        if (this.connection && !this.connection.peer.isClosed()) {
          shutdownRequested = await this.requestRuntimeShutdown(
            options.quit === true,
            Math.max(1, Math.floor(remainingMs())),
          );
        } else if (timedOutConnecting && remainingMs() > 0) {
          const graceMs = Math.max(50, Math.min(1_000, Math.floor(remainingMs() * 0.5)));
          const fallback = await awaitWithinBudget(
            runHostEffect(
              stopRunningWorkerEffect(this.controlRoot, {
                graceMs,
              }),
            ).catch(() => ({ stopped: false, pid: null })),
            remainingMs(),
          );
          if (!fallback.timedOut && fallback.value.pid != null) {
            shutdownRequested = true;
          }
        }
      }
      if (!options.shutdownRuntime && options.relaunching) await this.announceRelaunch();
    } finally {
      this.started = false;
      this.stopping = false;
      try {
        this.pendingAttachSocket?.destroy();
      } catch {
      }
      this.pendingAttachSocket = null;
      const connection = this.connection;
      this.connection = null;
      if (connection) connection.retired = true;
      connection?.dispose();
      const lateShutdown = options.shutdownRuntime
        ? { quit: options.quit === true }
        : null;
      void pendingConnect?.then(
        async (late) => {
          if (this.started && this.connectEpoch !== stopEpoch) return;
          if (this.connection === late) this.connection = null;
          late.retired = true;
          if (lateShutdown && !late.peer.isClosed()) {
            await late.peer
              .request(
                RUNTIME_CLIENT_METHODS.SHUTDOWN,
                this.shutdownParams(lateShutdown.quit),
                { timeoutMs: LATE_SHUTDOWN_RPC_TIMEOUT_MS },
              )
              .catch(() => undefined);
          }
          late.dispose();
        },
        () => undefined,
      );
      this.events.emit("runtime-disconnected", { reason: "stopped" });
    }
    if (shutdownRequested && remainingMs() > 0) {
      await this.waitForRuntimeExit(remainingMs());
    }
  }

  activeRuntimeDir(): string {
    return this.connection?.runtimeDir ?? this.sleepRecord.target?.dir ?? this.launch.dir;
  }

  private heldForUpdate(): string | null {
    if (!this.started || this.stopping || this.stopped) return "stopped";
    if (this.activation) return "activating";
    if (this.connecting || this.waking || this.pendingSleep) return "connecting";
    if (this.openCalls.holdsUpdate) return "calls";
    if (this.lentFront?.busy()) return "lent-ai";
    return this.sleepPhase === "asleep" || (this.connection && !this.connection.peer.isClosed()) ? null : "disconnected";
  }

  private availableForUpdate(): boolean {
    return this.heldForUpdate() === null;
  }

  private update(connection: Connection, action: RuntimeUpdateRequest["action"]) {
    return connection.peer.request<RuntimeUpdateResult>(
      RUNTIME_UPDATE,
      { action, attachmentId: connection.attachmentId } satisfies RuntimeUpdateRequest,
      { timeoutMs: RESTART_SHUTDOWN_RPC_TIMEOUT_MS + (action === "activate" ? 0 : UPDATE_SETTLE_MS + (action === "check" ? UPDATE_LONG_WAIT_MS : UPDATE_STEP_GRACE_MS)) },
    );
  }

  async canActivateRuntime(): Promise<boolean> {
    if (!(await this.settledForUpdate())) return false;
    const live = this.connection;
    if (!live) return true;
    const result = await this.update(live, "check").catch(() => null);
    if (result?.ok !== true) {
      getFileLogger()?.process("host.runtime-update-busy", { blockers: result?.blockers ?? ["no-answer"], ...(result?.openCalls?.length ? { runtimeCalls: result.openCalls } : {}) });
      return false;
    }
    return live === this.connection && (await this.settledForUpdate()) && live === this.connection;
  }

  /** Calls in flight come and go on a busy computer, so a moment between two of them is enough. */
  private async settledForUpdate(): Promise<boolean> {
    const until = performance.now() + UPDATE_SETTLE_MS;
    for (;;) {
      const held = this.heldForUpdate();
      if (!held) return true;
      if (held === "stopped" || held === "activating" || performance.now() >= until) {
        getFileLogger()?.process("host.runtime-update-busy", { blockers: [held], ...(held === "calls" ? { appCalls: this.openCalls.describeHolding() } : {}) });
        return false;
      }
      await runHostEffect(Effect.sleep(UPDATE_SETTLE_STEP_MS));
    }
  }

  async activateRuntime(
    dir: string,
    rollback: () => Promise<void>,
    commit?: () => Promise<void>,
    sourceDir = resolveSourceAppDir(dir),
  ): Promise<RuntimeActivation> {
    if (!(await this.settledForUpdate()) || !this.availableForUpdate()) return { status: "busy" };
    const target = { dir, sourceDir };
    const old = this.connection;
    const startedAt = performance.now();
    let release!: () => void;
    this.activation = new Promise<void>((resolve) => { release = resolve; });
    this.reconnectTimer?.cancel();
    this.reconnectTimer = null;
    this.lentFront?.setPhase("pending");
    let candidate: Connection | undefined;
    let resume = this.wakeResume;
    const message = (error: unknown) => error instanceof Error ? error.message : String(error);
    try {
      if (old) {
        const result = await this.update(old, "retire");
        if (!result.ok) {
          getFileLogger()?.process("host.runtime-update-busy", { blockers: result.blockers, ...(result.openCalls?.length ? { runtimeCalls: result.openCalls } : {}) });
          return { status: "busy" };
        }
        resume = result.ticket?.resume;
        this.lentFront?.workerGone();
      } else {
        this.leaveSleep();
      }
      this.sleepRecord.keeper.setSink(null);
      this.sleepRecord.keeper.sleep(() => {});
      await this.waitForRuntimeExit(RUNTIME_EXIT_TIMEOUT_MS);
      if (old) {
        this.connection = null;
        old.retired = true;
        old.dispose();
      }
      if (this.stopped) throw new Error("The runtime was stopped during the update.");
      this.wakeResume = resume;
      candidate = await this.connectOnce(false, target);
      if (this.stopped || candidate.peer.isClosed()) throw new Error("The replacement worker was stopped before commit.");
      await commit?.();
      if (this.stopped || candidate.peer.isClosed() || !(await this.update(candidate, "activate")).ok) {
        throw new Error("The replacement worker could not take over.");
      }
      this.sleepRecord.target = target;
      this.sleepRecord.keeper.awake();
      await this.adoptConnection(candidate, true);
      const stamp = candidate.buildStamp!;
      const pid = candidate.pid;
      getFileLogger()?.process("host.runtime-activated", {
        pid, stamp, previousPid: old?.pid ?? null, ms: Math.round(performance.now() - startedAt),
      });
      return { status: "active", stamp, pid };
    } catch (error) {
      let detail = message(error);
      candidate?.dispose();
      try {
        await rollback();
        if (!this.stopped && !this.connection) {
          await this.waitForRuntimeExit(RUNTIME_EXIT_TIMEOUT_MS);
          this.wakeResume = resume;
          this.sleepRecord.keeper.awake();
          await this.ensureConnected();
        }
      } catch (recoveryError) {
        detail += ` Recovery: ${message(recoveryError)}`;
      }
      getFileLogger()?.process("host.runtime-activation-failed", { detail });
      return { status: "failed", detail };
    } finally {
      this.activation = null;
      this.lentFront?.setPhase("awake");
      release();
      if (!this.stopped && !this.connection && this.sleepPhase === "awake") {
        this.sleepRecord.keeper.awake();
        this.events.emit("runtime-disconnected", { reason: "Stella is reconnecting to its runtime." });
        this.scheduleReconnect();
      }
    }
  }

  async restartRuntimeWorker(): Promise<boolean> {
    if (this.stopped || this.stopping || this.activation) return false;
    if (this.sleepPhase === "asleep") return true;
    return await this.requestRuntimeShutdown(false, RESTART_SHUTDOWN_RPC_TIMEOUT_MS);
  }

  private async requestRuntimeShutdown(
    quit: boolean,
    timeoutMs: number = RUNTIME_EXIT_TIMEOUT_MS,
  ): Promise<boolean> {
    const connection = this.connection;
    if (!connection || connection.peer.isClosed()) return false;
    await connection.peer
      .request(
        RUNTIME_CLIENT_METHODS.SHUTDOWN,
        this.shutdownParams(quit),
        { timeoutMs: Math.max(1, timeoutMs) },
      )
      .catch(() => undefined);
    return true;
  }

  private async announceRelaunch(): Promise<void> {
    const connection = this.connection;
    if (!connection || connection.peer.isClosed()) return;
    await connection.peer
      .request(RUNTIME_CLIENT_METHODS.RELAUNCHING, {}, { timeoutMs: RELAUNCH_ANNOUNCE_TIMEOUT_MS })
      .catch(() => undefined);
  }

  private async waitForRuntimeExit(exitTimeoutMs: number): Promise<void> {
    const stellaAppDir = this.controlRoot;
    const deadline = performance.now() + exitTimeoutMs;
    let attempt = 0;
    while (performance.now() < deadline && (await probeRunningWorker(stellaAppDir)) != null) {
      const delay = EXIT_POLL_DELAYS_MS[Math.min(attempt, EXIT_POLL_DELAYS_MS.length - 1)]!;
      attempt += 1;
      await runHostEffect(Effect.sleep(delay));
    }
  }

  async call(method: RuntimeHostCall, args: unknown[], notAdmittedRetries = 0): Promise<any> {
    while (this.activation) await this.activation;
    while (this.bringingOver && isRepeatableCall(method, args)) await this.bringingOver;
    if (this.stopped) {
      throw createRuntimeUnavailableError("Stella's runtime has been stopped.");
    }
    let woke = false;
    if (this.sleepEnabled) {
      if (this.pendingSleep) {
        getFileLogger()?.process("host.runtime-call-held", { method });
        while (this.pendingSleep) await this.pendingSleep.gate;
      }
      if (this.sleepPhase === "asleep") {
        const answer = this.answerWhileAsleep(method, args);
        if (answer) return answer.value;
        woke = true;
        this.wake(method);
      }
    }
    if (method === "configure") {
      this.configSnapshot = { ...this.configSnapshot, ...((args[0] ?? {}) as RuntimeConfigureParams) };
    }
    let answered = this.openCalls.begin(method, args);
    try {
      const connection = await this.ensureConnected().catch((error: unknown) => {
        if (!woke || this.stopped) throw error;
        getFileLogger()?.process("host.runtime-wake-retry", {
          error: error instanceof Error ? error.message.slice(0, 200) : String(error),
        });
        return this.ensureConnected();
      });
      let result: unknown;
      try {
        result = await connection.peer.request(RUNTIME_CLIENT_METHODS.CALL, {
          method,
          args,
          attachmentId: connection.attachmentId,
        } satisfies FencedRuntimeCallParams);
      } catch (error) {
        const cutByUpdate = connection.retired === true && isRepeatableCall(method, args);
        if (!(isNotAdmitted(error) || cutByUpdate) || notAdmittedRetries >= NOT_ADMITTED_RETRIES || this.stopped) throw error;
        getFileLogger()?.process("host.runtime-call-not-admitted", { method, retry: notAdmittedRetries + 1 });
        answered();
        try {
          await waitForPeerClosed(connection.peer, NOT_ADMITTED_WAIT_MS);
          return await this.call(method, args, notAdmittedRetries + 1);
        } finally {
          answered = this.openCalls.begin(method, args);
        }
      }
      if (method === "piChat") this.noteChatWatch(args[0]);
      if (method === "health" && result && typeof result === "object") {
        this.sleepRecord.health = result as Record<string, unknown>;
      } else if (method === "healthCheck") {
        this.sleepRecord.healthCheck = result;
      }
      return result;
    } finally {
      answered();
    }
  }

  private answerWhileAsleep(
    method: RuntimeHostCall,
    args: unknown[],
  ): { value: unknown } | null {
    switch (method) {
      case "health":
        return this.sleepRecord.health
          ? { value: { ...this.sleepRecord.health, workerPid: null, workerRunning: false, busy: false, replying: false, answering: false } }
          : null;
      case "healthCheck":
        return this.sleepRecord.healthCheck ? { value: this.sleepRecord.healthCheck } : null;
      case "ensureWorkerStarted":
        return { value: { ok: true } };
      // A sleeping runtime reads its extensions from disk when it wakes: nothing to reload now.
      case "applyRuntimeChanges":
        return { value: { mode: "swap", reloaded: 0, asleep: true } };
      case "piChat": {
        const request = (args[0] ?? {}) as { op?: unknown; conversationId?: unknown };
        if (request.op !== "unwatch" || typeof request.conversationId !== "string") return null;
        this.noteChatWatch(request);
        return { value: { ok: true } };
      }
      case "configure": {
        const next = { ...this.configSnapshot, ...((args[0] ?? {}) as RuntimeConfigureParams) };
        if (!sameConfig(next, this.configSnapshot)) {
          this.configSnapshot = next;
          return null;
        }
        return { value: { ok: true } };
      }
      default:
        return null;
    }
  }

  private onSleepRequest(connection: Connection, value: unknown): RuntimeSleepAnswer {
    const ticket = (value as RuntimeSleepRequest | null)?.ticket;
    if (
      !this.sleepEnabled ||
      !ticket ||
      !this.started ||
      this.stopped ||
      this.stopping ||
      connection.retired ||
      connection !== this.connection ||
      this.activation ||
      this.sleepPhase !== "awake" ||
      this.openCalls.size > 0 ||
      this.connecting ||
      this.lentFront?.busy()
    ) {
      return { accept: false };
    }
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.pendingSleep = {
      connection,
      ticket,
      gate,
      release,
      deadline: forkDelayed(SLEEP_COMMIT_TIMEOUT_MS, () => this.resolvePendingSleep("timeout")),
    };
    this.sleepPhase = "pending";
    this.lentFront?.setPhase("pending");
    return { accept: true };
  }

  private resolvePendingSleep(outcome: "asleep" | "cancelled" | "timeout"): void {
    const pending = this.pendingSleep;
    if (!pending) return;
    this.pendingSleep = null;
    pending.deadline.cancel();
    if (outcome === "asleep") {
      this.enterAsleep(pending.ticket, "worker-exited");
    } else {
      this.sleepPhase = "awake";
      this.lentFront?.setPhase("awake");
      if (outcome === "timeout") {
        getFileLogger()?.process("host.runtime-sleep-timeout", {});
      }
    }
    pending.release();
  }

  private enterAsleep(ticket: RuntimeSleepTicket, how: "worker-exited" | "adopted"): void {
    this.sleepPhase = "asleep";
    this.sleepRecord.asleep = ticket;
    this.wakeResume = ticket.resume;
    this.sleepRecord.keeper.setSink(null);
    this.sleepRecord.keeper.sleep((reason) => this.wake(reason));
    if (how === "worker-exited" || this.zoneAtSleep === null) this.zoneAtSleep = zoneKey();
    this.armWakeTimer(ticket);
    this.stopDriveWake?.();
    this.stopDriveWake = wakeOnDriveChange(this.options.initializeParams.stellaDataDirPath, () => this.wake("drive-change"));
    getFileLogger()?.process("host.runtime-asleep", {
      how,
      wakeInMs: ticket.wakeAt === null ? null : Math.max(0, ticket.wakeAt - Date.now()),
      heldSockets: this.sleepRecord.keeper.heldIds.length,
    });
    this.lentFront?.setPhase("asleep");
  }

  private armWakeTimer(ticket: RuntimeSleepTicket): void {
    this.wakeTimer?.cancel();
    this.wakeTimer = null;
    if (ticket.wakeAt === null && !ticket.zoneSensitive) return;
    const zoneAtSleep = this.zoneAtSleep ?? zoneKey();
    const tick = () => {
      this.wakeTimer = null;
      if (this.sleepPhase !== "asleep") return;
      const now = Date.now();
      if (ticket.wakeAt !== null && now >= ticket.wakeAt - WAKE_EARLY_MS) {
        this.wake("timer");
        return;
      }
      if (ticket.zoneSensitive && zoneKey() !== zoneAtSleep) {
        this.wake("time-zone");
        return;
      }
      const remaining =
        ticket.wakeAt === null
          ? WAKE_SLICE_MS
          : Math.min(WAKE_SLICE_MS, ticket.wakeAt - WAKE_EARLY_MS - now);
      this.wakeTimer = forkDelayed(Math.max(0, remaining), tick);
    };
    tick();
  }

  prewarm(): void {
    this.wake("prewarm");
  }

  private leaveSleep(): void {
    this.sleepPhase = "awake";
    this.sleepRecord.asleep = null;
    this.wakeTimer?.cancel();
    this.wakeTimer = null;
    this.stopDriveWake?.();
    this.stopDriveWake = null;
    this.sleepRecord.keeper.awake();
  }

  private wake(reason: string): void {
    if (this.sleepPhase !== "asleep" || this.activation) return;
    this.leaveSleep();
    this.lentFront?.setPhase("awake");
    this.waking = { reason, startedAt: performance.now() };
    if (!this.started || this.stopping) return;
    this.ensureConnected().catch((error) => {
      console.warn(
        "[runtime-client] Waking the runtime failed:",
        error instanceof Error ? error.message : error,
      );
      this.scheduleReconnect();
    });
  }

  private onPresenceSocketOp(value: unknown): { ok: true } {
    this.sleepRecord.keeper.handle(value as HeldSocketOp);
    return { ok: true };
  }

  private async ensureConnected(): Promise<Connection> {
    const live = this.connection;
    if (live && !live.peer.isClosed()) return live;
    this.connecting ??= this.connect().finally(() => {
      this.connecting = null;
    });
    return await this.connecting;
  }

  private async connect(): Promise<Connection> {
    let retriedWithoutAot = false;
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.connectOnce();
      } catch (error) {
        if (!retriedWithoutAot && isQuarantinedAotStart(error)) {
          retriedWithoutAot = true;
          attempt -= 1;
          console.warn(
            `[runtime-client] ${error.message} Starting the runtime without it.`,
          );
          continue;
        }
        if (isNotAdmitted(error) && attempt < NOT_ADMITTED_ATTACH_RETRIES && !this.stopped) {
          getFileLogger()?.process("host.runtime-attach-not-admitted", { attempt: attempt + 1 });
          await new Promise<void>((resolve) => {
            forkDelayed(NOT_ADMITTED_ATTACH_DELAY_MS, resolve);
          });
          continue;
        }
        if (!isServerMismatch(error) || attempt >= SERVER_MISMATCH_RETRIES) {
          throw error;
        }
        console.warn(
          "[runtime-client] Runtime changed between probe and attach; re-probing.",
        );
      }
    }
  }

  private async connectOnce(sourceRestarted = false, stage?: RuntimeTarget): Promise<Connection> {
    const epoch = this.connectEpoch;
    if (this.controlRoot !== this.launch.sourceDir && !(await probeRunningWorker(this.controlRoot))) {
      this.controlRoot = this.launch.sourceDir;
    }
    const stellaAppDir = this.controlRoot;
    const target = stage ?? this.sleepRecord.target ?? this.launch;
    const entry = await this.resolveWorkerEntry(target, Boolean(stage));
    const attached = await startOrAttachWorker({
      stellaAppDir,
      ...entry,
      ...(stage ? { freshOnly: true } : {}),
      env: {
        STELLA_APP_DIR: target.dir,
        STELLA_RUNNING_APP_DIR: target.dir,
        STELLA_SOURCE_DIR: target.sourceDir,
        ...(target !== this.launch ? {
          STELLA_APP_RESOURCES_PATH: "",
          STELLA_NATIVE_HOST_DIR: this.launch.dir,
          STELLA_RUNE_ROOT: path.join(target.dir, "packages", "desktop-rune"),
          STELLA_PREBUILT_RELEASE: isPrebuiltReleaseDir(target.dir) ? "1" : "0",
        } : {}),
      },
      ...(this.bunBinaryPath() ? { bunBinaryPath: this.bunBinaryPath() } : {}),
      expectedProtocolVersion: STELLA_RUNTIME_CLIENT_PROTOCOL_VERSION,
      ...(process.versions.electron ? { hostExecutablePath: process.execPath } : {}),
      verifyIdentity: { launchEnv: readRuntimeLaunchEnv(process.env) },
      ...(this.options.beforeRuntimeStarts ? { beforeSpawn: this.options.beforeRuntimeStarts } : {}),
    });
    if ((this.stopped || epoch !== this.connectEpoch) && !(this.stopShutdownMode && this.stopping)) {
      attached.socket.destroy();
      if (this.stopShutdownMode) {
        void runHostEffect(
          stopRunningWorkerEffect(stellaAppDir, { graceMs: LATE_SHUTDOWN_RPC_TIMEOUT_MS }),
        ).catch(() => undefined);
      }
      throw createRuntimeUnavailableError("Stella's runtime has been stopped.");
    }
    const handle = attachJsonRpcPeerToStreams({
      input: attached.socket,
      output: attached.socket,
      onError: (error) => {
        console.error("[runtime-client] RPC error:", error);
      },
    });
    const connection: Connection = {
      runtimeDir: attached.identity?.runtimeDir ?? target.dir,
      buildStamp: attached.identity?.buildStamp ?? null,
      peer: handle.peer,
      dispose: () => {
        handle.dispose();
        attached.socket.end();
      },
      pid: attached.identity?.pid ?? attached.pid,
      attachmentId: randomUUID(),
      serverId: attached.identity?.serverId ?? null,
      retired: false,
    };
    handle.peer.registerRequestHandler(
      RUNTIME_CLIENT_METHODS.HOST_HANDLER,
      (params) => this.runHostHandler(connection, params),
    );
    handle.peer.registerRequestHandler(RUNTIME_CLIENT_METHODS.SLEEP, async (params) =>
      this.onSleepRequest(connection, params),
    );
    handle.peer.registerNotificationHandler(RUNTIME_CLIENT_METHODS.SLEEP_CANCEL, () => {
      if (this.pendingSleep?.connection === connection) this.resolvePendingSleep("cancelled");
    });
    handle.peer.registerNotificationHandler(
      RUNTIME_CLIENT_METHODS.EVENT,
      (params) => {
        if (this.stopping) return;
        const event = params as FencedRuntimeEventParams;
        if (typeof event?.name !== "string") return;
        if (!this.acceptsFrame(connection, event.attachmentId, `event:${event.name}`)) {
          return;
        }
        if (this.activation && event.name.startsWith("runtime-")) return;
        this.events.emit(event.name, event.payload);
      },
    );
    handle.peer.on("closed", () => this.handleConnectionLost(connection));
    const fence: RuntimeAttachFence = {
      attachmentId: connection.attachmentId,
      expectedRootHash: attached.paths.rootHash,
      ...(connection.serverId ? { expectedServerId: connection.serverId } : {}),
    };
    const sourceChanged = stage || sourceRestarted || this.options.keepsChangedRuntime ? undefined : attached.sourceChanged;
    this.pendingAttachSocket = attached.socket;
    if (sourceChanged) await leadWorkerChange(attached.paths, attached.pid, sourceChanged);
    const wakeResume = this.wakeResume;
    this.wakeResume = undefined;
    forgetCarriedValuesBefore(wakeResume?.carry, this.configSnapshot.enteredValuesForgottenAt);
    try {
      const result = await handle.peer.request<FencedRuntimeAttachResult>(
        stage ? RUNTIME_STAGE : RUNTIME_CLIENT_METHODS.ATTACH,
        {
          initializeParams: { ...this.options.initializeParams, stellaAppDir: connection.runtimeDir },
          ...(this.options.disableLocalScheduler
            ? { disableLocalScheduler: true }
            : {}),
          ...(this.sleepEnabled
            ? {
                sleep: {
                  capable: true as const,
                  heldSockets: this.sleepRecord.keeper.heldIds,
                  ...(Object.keys(this.configSnapshot).length > 0
                    ? { config: this.configSnapshot }
                    : {}),
                  ...(wakeResume ? { resume: wakeResume } : {}),
                },
              }
            : {}),
          ...fence,
          ...(this.activation && !this.sleepEnabled ? { initialConfig: this.configSnapshot } : {}),
        } satisfies RuntimeClientAttachParams & RuntimeAttachFence,
        this.activation ? { timeoutMs: 30_000 } : {},
      );
      if (stage && (!attached.spawned || !result.hostCreated || !connection.serverId ||
        connection.serverId !== result.serverId || result.pid !== connection.pid ||
        attached.identity?.runtimeDir !== target.dir || !connection.buildStamp ||
        connection.buildStamp !== entry.sourceStamp?.slice(0, 32))) {
        throw new Error("The replacement worker did not confirm the requested runtime build.");
      }
      if (
        (connection.serverId &&
          result.serverId !== undefined &&
          result.serverId !== connection.serverId) ||
        result.attachmentId !== connection.attachmentId
      ) {
        throw new RpcError(
          RPC_ERROR_CODES.INVALID_PARAMS,
          `${RUNTIME_SERVER_MISMATCH}: attached to runtime ${String(result.serverId)} / attachment ${String(result.attachmentId)}, expected ${String(connection.serverId)} / ${connection.attachmentId}.`,
        );
      }
    } catch (error) {
      this.wakeResume ??= wakeResume;
      connection.retired = true;
      handle.dispose();
      attached.socket.destroy();
      throw error;
    } finally {
      if (this.pendingAttachSocket === attached.socket) {
        this.pendingAttachSocket = null;
      }
    }
    if (this.stopped || epoch !== this.connectEpoch) {
      if (this.stopShutdownMode && this.stopping) {
        return connection;
      }
      if (this.stopShutdownMode && !connection.peer.isClosed()) {
        await connection.peer
          .request(
            RUNTIME_CLIENT_METHODS.SHUTDOWN,
            this.shutdownParams(this.stopShutdownMode.quit),
            { timeoutMs: LATE_SHUTDOWN_RPC_TIMEOUT_MS },
          )
          .catch(() => undefined);
      }
      connection.retired = true;
      handle.dispose();
      attached.socket.destroy();
      throw createRuntimeUnavailableError("Stella's runtime has been stopped.");
    }
    if (connection.retired) {
      throw new RpcError(
        RPC_ERROR_CODES.RUNTIME_UNAVAILABLE,
        "The Stella runtime connection closed while attaching.",
      );
    }
    if (stage) return connection;
    const changed = sourceChanged ? await this.restartChangedRuntime(connection, sourceChanged) : null;
    if (changed === "restarted") {
      this.wakeResume ??= wakeResume;
      connection.retired = true;
      handle.dispose();
      attached.socket.destroy();
      return await this.connectOnce(true);
    }
    await this.adoptConnection(connection, attached.spawned);
    if (changed) void this.bringOver(connection);
    return connection;
  }

  private async adoptConnection(connection: Connection, spawned: boolean): Promise<void> {
    const previous = this.connection;
    if (previous && previous !== connection) {
      previous.retired = true;
      previous.dispose();
    }
    this.connection = connection;
    this.reconnectAttempt = 0;
    if (this.sleepEnabled) {
      this.sleepRecord.keeper.setSink((events) =>
        this.call("presenceSocketEvents", [events]).then(
          () => "delivered" as const,
          (error: unknown) => {
            console.warn(
              "[runtime-client] Presence frames could not reach the runtime:",
              error instanceof Error ? error.message : error,
            );
            if (isNotAdmitted(error)) return "not-admitted" as const;
            throw error;
          },
        ),
      );
    }
    const waking = this.waking;
    this.waking = null;
    if (this.activation || waking) {
      await this.restoreChatWatches(connection);
      if (!waking) return;
      getFileLogger()?.process("host.runtime-woke", {
        reason: waking.reason,
        ms: Math.round(performance.now() - waking.startedAt),
        spawned,
        pid: connection.pid,
      });
      return;
    }
    this.events.emit("runtime-connected", undefined);
    void this.call("health", []).then(
      (snapshot) => this.events.emit("runtime-ready", snapshot),
      () => undefined,
    );
  }

  /**
   * A reused worker runs other runtime sources than this checkout (`sourceChanged`): it restarts now, the way an
   * applied update restarts it, so what this host serves is the checked-out code. The host waits for it to go and
   * starts a fresh one ("restarted"), so no call reaches the old code. A worker with a reply or tasks running ("busy")
   * or one that didn't go in time ("kept") is used until it can go (`bringOver`).
   */
  private async restartChangedRuntime(
    connection: Connection,
    change: { workerStamp: string; checkoutStamp: string },
  ): Promise<"restarted" | "busy" | "kept"> {
    const request = (method: RuntimeHostCall, args: unknown[]) =>
      connection.peer.request<unknown>(
        RUNTIME_CLIENT_METHODS.CALL,
        { method, args, attachmentId: connection.attachmentId } satisfies FencedRuntimeCallParams,
        { timeoutMs: SOURCE_CHANGED_CALL_TIMEOUT_MS },
      );
    const health = (await request("health", []).catch(() => null)) as { busy?: unknown; replying?: unknown } | null;
    const replying = !health || health.replying === true || health.busy === true;
    const startedAt = performance.now();
    getFileLogger()?.process("host.runtime-source-changed", {
      pid: connection.pid,
      workerStamp: change.workerStamp,
      checkoutStamp: change.checkoutStamp,
      replying,
    });
    if (replying) return "busy";
    try {
      await request("requestRuntimeRestart", [{ now: true }]);
    } catch (error) {
      getFileLogger()?.process("host.runtime-source-restart-failed", {
        pid: connection.pid,
        error: error instanceof Error ? error.message.slice(0, 200) : String(error),
      });
      return "kept";
    }
    await waitForPeerClosed(connection.peer, SOURCE_CHANGED_RESTART_WAIT_MS);
    const restarted = connection.peer.isClosed();
    getFileLogger()?.process("host.runtime-source-restarted", {
      pid: connection.pid,
      restarted,
      ms: Math.round(performance.now() - startedAt),
    });
    return restarted ? "restarted" : "kept";
  }

  /**
   * Replaces a busy worker on older sources once its running steps end. The host asks, and lets the tasks go on between
   * tries: told to restart, the worker would ask itself again every second and hold their new steps nearly all the time
   * (`leadWorkerChange`). After a few refusals the worker's own check waits longer once (update-boundary.ts).
   */
  private async bringOver(connection: Connection): Promise<void> {
    const startedAt = performance.now();
    const current = () =>
      connection === this.connection && !connection.retired && !connection.peer.isClosed() && !this.stopped && !this.stopping;
    let holdCalls = false;
    for (let tries = 1; current(); tries += 1) {
      const answer: "goes" | string[] = await this.askToGo(connection, holdCalls).catch(() => ["unanswered"]);
      if (answer === "goes") {
        await waitForPeerClosed(connection.peer, SOURCE_CHANGED_RESTART_WAIT_MS);
        const left = connection.peer.isClosed();
        getFileLogger()?.process("host.runtime-brought-over", { pid: connection.pid, tries, left, ms: Math.round(performance.now() - startedAt) });
        // It holds every new step until it goes: one that said yes and stays is ended.
        if (!left && current()) await runHostEffect(stopRunningWorkerEffect(this.controlRoot)).catch(() => undefined);
        return;
      }
      holdCalls = answer.includes("calls");
      const held = holdCalls || answer.includes("tool-calls");
      await runHostEffect(Effect.sleep(held ? BRING_OVER_AGAIN_MS : BRING_OVER_SOON_MS));
    }
  }

  /** "goes", or what holds it; a refusal that names nothing is "unanswered". `holdCalls`: a worker before release 142 also refuses while any call from this host is open. */
  private async askToGo(connection: Connection, holdCalls: boolean): Promise<"goes" | string[]> {
    const free = () => !this.activation && !this.pendingSleep && connection === this.connection;
    if (!free()) return ["host"];
    const check = await this.update(connection, "check");
    if (!check.ok && !check.blockers.includes("calls")) return check.blockers.length > 0 ? check.blockers : ["unanswered"];
    if (!free()) return ["host"];
    const answer = this.update(connection, "retire");
    if (holdCalls) {
      const held = answer.catch(() => undefined).finally(() => {
        if (this.bringingOver === held) this.bringingOver = null;
      });
      this.bringingOver = held;
    }
    const result = await answer;
    if (!result.ok) {
      getFileLogger()?.process("host.runtime-update-busy", { blockers: result.blockers, ...(result.openCalls?.length ? { runtimeCalls: result.openCalls } : {}) });
      return result.blockers.length > 0 ? result.blockers : ["unanswered"];
    }
    if (result.ticket?.resume) this.wakeResume = result.ticket.resume;
    return "goes";
  }

  private noteChatWatch(request: unknown): void {
    const { op, conversationId } = (request ?? {}) as { op?: unknown; conversationId?: unknown };
    if (typeof conversationId !== "string" || (op !== "watch" && op !== "unwatch")) return;
    const count = (this.chatWatches.get(conversationId) ?? 0) + (op === "watch" ? 1 : -1);
    if (count > 0) this.chatWatches.set(conversationId, count);
    else this.chatWatches.delete(conversationId);
  }

  private async restoreChatWatches(connection: Connection): Promise<void> {
    await Promise.all(
      [...this.chatWatches].map(async ([conversationId, count]) => {
        try {
          let snapshot: unknown;
          for (let i = 0; i < count; i += 1) {
            const result = (await connection.peer.request(RUNTIME_CLIENT_METHODS.CALL, {
              method: "piChat",
              args: [{ op: "watch", conversationId }],
              attachmentId: connection.attachmentId,
            } satisfies FencedRuntimeCallParams, this.activation ? { timeoutMs: SOURCE_CHANGED_CALL_TIMEOUT_MS } : {})) as { snapshot?: unknown } | null;
            snapshot ??= result?.snapshot;
          }
          if (snapshot) this.events.emit("pi-chat-events", { conversationId, events: [snapshot] });
        } catch (error) {
          getFileLogger()?.process("host.runtime-watch-restore-failed", {
            conversationId,
            error: error instanceof Error ? error.message.slice(0, 200) : String(error),
          });
        }
      }),
    );
    if (this.chatWatches.size > 0) {
      getFileLogger()?.process("host.runtime-watches-restored", { conversations: this.chatWatches.size });
    }
  }

  private acceptsFrame(
    connection: Connection,
    attachmentId: string | undefined,
    label: string,
  ): boolean {
    let reason: string | null = null;
    if (connection.retired) {
      reason = "retired-connection";
    } else if (!this.started) {
      reason = "client-stopped";
    } else if (attachmentId !== connection.attachmentId) {
      reason = "attachment-mismatch";
    }
    if (!reason) return true;
    this.noteFenceDrop(reason, label, connection, attachmentId);
    return false;
  }

  private noteFenceDrop(
    reason: string,
    label: string,
    connection: Connection,
    attachmentId: string | undefined,
  ): void {
    this.fenceDrops += 1;
    const now = steadyNow();
    const last = this.fenceLogAt.get(reason) ?? 0;
    if (now - last < FENCE_LOG_WINDOW_MS) return;
    this.fenceLogAt.set(reason, now);
    console.warn(
      `[runtime-client] Dropped stale runtime frame (${reason}): ${label} attachment=${String(attachmentId)} connection=${connection.attachmentId} server=${String(connection.serverId)} totalDropped=${this.fenceDrops}`,
    );
  }

  private async resolveWorkerEntry(target: RuntimeTarget, requireStamp: boolean): Promise<{
    workerEntryPath: string;
    workerExecutable?: { path: string; stamp: string };
    sourceStamp?: string;
  }> {
    if (target === this.launch && this.options.workerEntryPath) return { workerEntryPath: this.options.workerEntryPath };
    const bunBinaryPath = this.bunBinaryPath() ?? resolveBunBinaryPath();
    const entry = await resolveRuntimeWorkerEntryAsync({ root: target.dir, bunBinaryPath, requireStamp });
    const aotReason =
      entry.aot && !entry.aot.usable && !["disabled", "failed"].includes(entry.aot.reason)
        ? entry.aot.reason
        : null;
    const bytecodeReason = entry.bytecode && !entry.bytecode.usable ? entry.bytecode.reason : null;
    const notUsable = aotReason ?? bytecodeReason;
    if (notUsable && !entry.executable && target === this.launch) {
      requestRuntimeBytecodeBuild({
        stellaRoot: target.dir,
        bunBinaryPath,
        reason: notUsable,
      });
    }
    if (entry.executable) pruneRuntimeAotExecutables(target.dir, entry.executable.path);
    return {
      workerEntryPath: entry.path,
      ...(entry.executable ? { workerExecutable: entry.executable } : {}),
      ...(entry.sourceStamp ? { sourceStamp: entry.sourceStamp } : {}),
    };
  }

  private bunBinaryPath(): string | undefined {
    return (
      this.options.bunBinaryPath ?? (process.env.STELLA_BUN_PATH?.trim() || undefined)
    );
  }

  private handleConnectionLost(connection: Connection): void {
    connection.retired = true;
    if (this.pendingSleep?.connection === connection) {
      if (this.connection === connection) this.connection = null;
      this.resolvePendingSleep("asleep");
      return;
    }
    if (this.connection !== connection) return;
    this.connection = null;
    this.lentFront?.workerGone();
    if (this.activation) return;
    this.events.emit("runtime-disconnected", {
      reason: "Stella is reconnecting to its runtime.",
    });
    if (this.started && !this.stopping) this.scheduleReconnect(connection.pid);
  }

  private scheduleReconnect(gonePid?: number): void {
    if (this.activation || this.reconnectTimer || !this.started || this.stopping) return;
    const delay =
      RECONNECT_DELAYS_MS[
        Math.min(this.reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)
      ]!;
    const first = this.reconnectAttempt === 0 && Boolean(gonePid);
    this.reconnectAttempt += 1;
    const deadline = performance.now() + delay;
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === "EPERM";
      }
    };
    const wait = () =>
      first && performance.now() < deadline && alive(gonePid!)
        ? REAP_POLL_MS
        : 0;
    const attempt = () => {
      this.reconnectTimer = null;
      if (!this.started || this.stopping) return;
      const more = wait();
      if (more > 0) {
        this.reconnectTimer = forkDelayed(more, attempt);
        return;
      }
      this.ensureConnected().catch((error) => {
        console.warn(
          "[runtime-client] Reconnect failed:",
          error instanceof Error ? error.message : error,
        );
        this.scheduleReconnect();
      });
    };
    this.reconnectTimer = forkDelayed(first ? 0 : delay, attempt);
  }

  private async runHostHandler(
    connection: Connection,
    value: unknown,
  ): Promise<unknown> {
    const params = value as FencedRuntimeHostHandlerParams | null;
    const name = params?.name;
    if (
      !this.acceptsFrame(
        connection,
        params?.attachmentId,
        `hostHandler:${String(name)}`,
      )
    ) {
      throw new RpcError(
        RPC_ERROR_CODES.INVALID_PARAMS,
        `${RUNTIME_ATTACHMENT_STALE}: ${String(name)} was sent to a route this app no longer serves.`,
      );
    }
    if (name === "presenceSocket" && this.sleepEnabled) {
      return this.onPresenceSocketOp(Array.isArray(params?.args) ? params.args[0] : undefined);
    }
    if (name === "lentAiFront" && this.lentFront) {
      return await this.lentFront.register(Array.isArray(params?.args) ? params.args[0] : undefined);
    }
    const handler = isRuntimeHostHandler(name)
      ? this.options.hostHandlers[name]
      : undefined;
    if (!handler && name === "lentAiFront" && !this.sleepEnabled) return false;
    if (!handler) {
      throw new RpcError(
        RPC_ERROR_CODES.METHOD_NOT_FOUND,
        `This app does not serve ${String(name)}.`,
      );
    }
    const args = Array.isArray(params?.args) ? params.args : [];
    return await (handler as (...args: unknown[]) => unknown)(...args);
  }
}

const isQuarantinedAotStart = (error: unknown): error is WorkerStartFailedError =>
  error instanceof WorkerStartFailedError && error.aotQuarantined;

const isServerMismatch = (error: unknown): boolean =>
  error instanceof Error && error.message.includes(RUNTIME_SERVER_MISMATCH);

