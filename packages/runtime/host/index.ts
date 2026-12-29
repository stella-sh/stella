import { claudeFableUsesCredits, type ClaudeLoginPlan } from "@stella/contracts/claude-plan";
import { ALWAYS_ON_CAPABILITY, type AlwaysOnChoice } from "@stella/contracts/always-on";
import { topTierPlansFrom } from "@stella/contracts/always-on-status";
import type { BackendClient } from "@stella/contracts/backend/client";
import { deviceEngineOfModel } from "@stella/contracts/execution-context";
import { MORNING_BRIEF_FOR_EVERYONE } from "@stella/contracts/morning-brief";
import { typedTextAsPasted } from "@stella/contracts/pasted-text";
import { getAgentRuntimeEngine, getModelOverride } from "@stella/node-shared/preferences/local-preferences.js";
import { steadyNow } from "@stella/contracts/server-clock";
import { EventEmitter } from "node:events";
import { existsSync, promises as fs, statfsSync } from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { availableParallelism, homedir, hostname, loadavg } from "node:os";
import { machineLoadChanged, type MachineLoad } from "@stella/contracts/machine-load";
import { AGENT_STOP_WIRE_REASON } from "@stella/contracts/agent-status";
import { readAgentLineage } from "@stella/contracts/agent-depth";
import { portableFileName } from "@stella/contracts/chat-attachments";
import { DISPATCH_PAYLOAD_MAX_BYTES } from "@stella/contracts/turn-plane/placement";
import { refusedAttachmentLimit, withinAttachmentLimit } from "@stella/contracts/turn-plane/turn-attachments";
import { TURN_ATTACHMENTS_MAX } from "@stella/contracts/turn-plane/turn-start";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  BackendRequestError,
  backendTokenExpiryMs,
} from "@stella/contracts/backend/client";
import {
  leaseBackendClient,
  type BackendClientLease,
} from "@stella/contracts/backend/shared-client";
import { resolveRuntimeWorkerEntry } from "../kernel/shared/runtime-paths.js";
import { forgetEnteredValuesBefore } from "../kernel/shared/entered-values.js";
import { getFileLogger } from "@stella/node-shared/observability/file-logger.js";
import type { LocalSchedulerService } from "../kernel/local-scheduler-service.js";
import { executionPlacementMissing, isExecutionPlacementEligible } from "./execution-placement-eligibility.js";
import {
  ConversationPlacements,
  isCloudHandedOff,
  isDispatchEnded,
  type SubmittingPlacement,
} from "./placed-dispatch.js";
import { AGENT_RUN_RPC_OPTIONS } from "./agent-run-request.js";
import {
  getDesktopDatabasePath,
  initializeDesktopDatabase,
} from "@stella/node-shared/storage/database-init.js";
import {
  METHOD_NAMES,
  NOTIFICATION_NAMES,
  STELLA_RUNTIME_PROTOCOL_VERSION,
} from "@stella/contracts/protocol";
import {
  DEVICE_REQUEST_CLOUD_ASKER,
  isDeviceClaudeLoginRequestMethod,
} from "@stella/contracts/turn-plane/device-requests";
import { createRuntimeUnavailableError } from "@stella/contracts/protocol/rpc-peer";
import { RuntimeWorkerLifecycleController } from "./worker-lifecycle.js";
import { buildInprocConnectionFactory } from "./inproc-connection.js";
import { resolveRuntimePaths } from "@stella/node-shared/worker/runtime-paths.js";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import { forkDelayed, forkInterval, hostRuntime, type HostTimerHandle } from "./effect-runtime.js";
import {
  clearPendingWorkerRestartFlag,
  evaluateWorkerStaleness,
  persistPendingWorkerRestartFlag,
  quiescencePollEffect,
} from "./staleness.js";
import { HOST_CHALLENGE_TOKEN_METHOD } from "./challenge-token-method.js";
import {
  HOST_DEVICE_SIGNING_METHOD,
  MAX_DEVICE_SIGNING_INPUT_LENGTH,
} from "./device-signing-method.js";
import { isDelegatedDeviceSigningInput } from "@stella/contracts/gateway/dpop";
import { PI_BRAIN_ELSEWHERE_CODE, piBrainHandoffPrompt } from "@stella/contracts/turn-plane/pi-brain";
import type {
  HostDeviceIdentity,
  RuntimeAttachmentRef,
  RuntimeAutomationTurnResult,
  RuntimeChatPayload,
  RuntimeConfigureParams,
  RuntimeLocalAgentRequest,
} from "@stella/contracts/protocol";
import type { JsonRpcPeer } from "@stella/contracts/protocol/rpc-peer";
import type {
  HeldSocketEvent,
  RuntimeClientAttachParams,
  RuntimeSleepResume,
  RuntimeSleepTicket,
} from "@stella/contracts/protocol/runtime-client";
import { HeldPresenceSockets } from "./held-presence-sockets.js";
import { isDrivePlaceholder } from "@stella/node-shared/shared/drive-placeholder.js";
import { resolveJwtOwnerScope } from "@stella/node-shared/shared/jwt-owner-scope.js";
import { serveLinkedFile } from "./device-request-server.js";
import { tokenSubject } from "../kernel/runner/backend-session.js";
import type { PlacementSleepResume } from "./execution-placement-bridge.js";
import type {
  LocalCronJobCreateInput,
  LocalCronJobRecord,
  LocalCronJobUpdatePatch,
  LocalHeartbeatUpsertInput,
} from "@stella/contracts/scheduling";
import { scheduleGoneText } from "@stella/contracts/agent-waiting";
import {
  attachmentContentType,
  extensionForContentType,
} from "@stella/contracts/attachment-content-type";
import type {
  AgentMessageDeviceOutcome,
  AgentStopDeviceOutcome,
  AgentStopDeviceReceipt,
  DispatchPayload,
  DispatchSummary,
} from "@stella/contracts/turn-plane/placement";
import { SqliteConnection, type SqliteDatabase } from "@stella/node-shared/storage/shared.js";
import { checkpointConnectionOffThread } from "@stella/node-shared/storage/wal-checkpoints.js";
import type { CloudSchedules } from "./cloud-schedules.js";
import type { ScheduleCheckAnswer } from "@stella/contracts/backend/schedules";
import type { RuntimeHostHandler } from "./client-protocol.js";
import type {
  DispatchWatchHandle,
  ExecutionPlacementAvailability,
  ExecutionPlacementBridge,
} from "./execution-placement-bridge.js";
import type {
  PiChatBrainResult,
  PiChatRequest,
  PiJournalRequest,
  PiChatSend,
  PiChatSendStatus,
} from "@stella/contracts/pi-chat";
import type { InprocWorkerAttach } from "./inproc-connection.js";
import { appServiceCalls } from "./app-services/index.js";
import { accountOfToken, currentWorkAccount, inWorkAs, isOtherAccounts, OTHER_ACCOUNT_MESSAGE, OtherAccountError } from "../kernel/shared/work-accounts.js";
import { republishLentAi, setLentAiFront } from "../kernel/shared/lent-ai-endpoint.js";
import {
  restartReason,
  restartsNow,
  staleRecordOf,
  transitionWorkerPhase,
  WORKER_CURRENT,
  type WorkerPhase,
  type WorkerPhaseEvent,
} from "./worker-phase.js";
import type {
  WorkerConnection,
  WorkerHealthSnapshot,
} from "./worker-lifecycle.js";
type HostHandler = (...args: any[]) => any;

const DRIVE_KEEP_CONFIG_WAIT_MS = 3_000;
const forWorkOfNow = <T extends object>(payload: T): T & { workAccount?: string } => {
  const workAccount = currentWorkAccount();
  return workAccount === undefined ? payload : { ...payload, workAccount };
};

const placementPrincipal = (backendUrl: string | null, authToken: string | null): string | null => {
  const subject = tokenSubject(authToken);
  if (!backendUrl || !subject) return null;
  try {
    return `${new URL(backendUrl).origin}|${subject}`;
  } catch {
    return null;
  }
};
export type StellaRuntimeHostHandlers = Partial<
  Record<RuntimeHostHandler, HostHandler>
> &
  Record<
    | "getDeviceIdentity"
    | "askUser"
    | "requestSecureInput"
    | "useSecureValue"
    | "displayUpdate",
    HostHandler
  >;
export type StellaRuntimeHostOptions = {
  initializeParams: RuntimeClientAttachParams["initializeParams"];
  hostHandlers: StellaRuntimeHostHandlers;
  activation?: Promise<void>;
  initialConfig?: RuntimeConfigureParams;
  sleepResume?: RuntimeSleepResume;
  hostHeldPresence?: boolean;
  workerMode?: "child" | "inproc";
  workerEntryPath?: string;
  disableLocalScheduler?: boolean;
  inprocWorker?: {
    attach: InprocWorkerAttach;
    restartProcess: (reason: string) => void;
    updateBlockers: (step: "check" | "retire") => Promise<string[]>;
    /** Lets go the tool calls a "retire" step holds, when the worker is not replaced after all. */
    releaseUpdate?: () => void;
    controlRoot?: string;
  };
};
type WorkerRequestHandler = (params: any) => unknown;
type WorkerNotificationHandler = (params: any) => void;
type WorkerPeerRegistrar = {
  registerRequestHandler(method: string, handler: WorkerRequestHandler): void;
  registerNotificationHandler(
    method: string,
    handler: WorkerNotificationHandler,
  ): void;
};
type WorkerRequestOptions = {
  ensureWorker: boolean;
  recordActivity: boolean;
  retryOnceOnDisconnect?: boolean;
  admitsTurn?: boolean;
  rpc?: Parameters<JsonRpcPeer["request"]>[2];
};
type PlacedChatPayload = RuntimeChatPayload & {
  handoff?: boolean;
  idempotencyKey?: string;
  handoffModel?: string;
  workAccount?: string;
};
type PlacedChatTarget =
  | { mode: "cloud" }
  | { mode: "device"; deviceId: string };
const STOPPED_BEFORE_READ = "It was stopped before Stella read it.";
/** The person stopped a send while it was still being placed: it is answered nowhere. */
class StoppedWhilePlacedError extends Error {
  constructor() {
    super(STOPPED_BEFORE_READ);
    this.name = "StoppedWhilePlacedError";
  }
}
const movedSendKey = (requestId: string) => `${requestId}:cloud`.slice(0, 128);
// A send the UI marks hidden (a note from the chat itself) stays hidden wherever Stella answers it.
const hiddenSend = (payload: RuntimeChatPayload): boolean =>
  (payload.messageMetadata as { ui?: { visibility?: unknown } } | undefined)?.ui?.visibility === "hidden";
const untakenReason = (status: DispatchSummary) =>
  status.errorMessage?.trim() ||
  (status.state === "blocked" ? "It was not accepted where Stella runs." : "It failed where Stella runs.");
type PlacedDispatch = {
  dispatchId: string;
  runId: string;
  requestId: string | undefined;
  conversationId: string;
  userMessageId: string;
  subscription: DispatchWatchHandle | null;
};
const requireRuntime = createRequire(import.meta.url);
const loadSqliteDatabaseCtorSync = (): new (path: string) => SqliteDatabase => {
  if (process.versions.bun) {
    const bunSqlite = requireRuntime("bun:sqlite");
    if (typeof bunSqlite.Database === "function") return bunSqlite.Database;
  } else {
    const nodeSqlite = requireRuntime("node:sqlite");
    if (typeof nodeSqlite.DatabaseSync === "function") {
      return nodeSqlite.DatabaseSync;
    }
  }
  throw new Error("No compatible SQLite builtin is available.");
};
const DESTINATION_HANDOFF_DELAY_MS = 500;
const PLACED_ATTACHMENT_MAX_BYTES = 20 * 1024 * 1024;
const PLACED_UPLOADS_AT_ONCE = 4;
const LOCAL_SCHEDULER_DEFER_MS = 400;
const LOCAL_SCHEDULER_RETRY_BASE_MS = 1_000;
const LOCAL_SCHEDULER_RETRY_MAX_MS = 60_000;
const LOCAL_SCHEDULER_MAX_RETRIES = 10;
const parseDisplayUpdateParams = (params: unknown) => {
  if (params && typeof params === "object") {
    const record = params as Record<string, unknown>;
    if (record.payload && typeof record.payload === "object") {
      return record.payload;
    }
    if (typeof record.kind === "string") {
      return record;
    }
  }
  throw new Error("Invalid host display update payload.");
};
const NOW_RESTART_RETRY_MS = 1_000;
/** After running calls refused a restart, the tasks go on this long before the next try: a try holds their new steps. */
const RESTART_AGAIN_MS = 45_000;
export const isWorkerReplyingForRestart = (
  health: WorkerHealthSnapshot | null | undefined,
) => health != null && health.piReplying === true;
export const isWorkerBusyForRestart = (
  health: WorkerHealthSnapshot | null | undefined,
) => health != null && health.piBusy === true;
class HostEvents extends EventEmitter {
  anyListeners = new Set<(eventName: string, payload: unknown) => void>();
  emit(eventName: string, ...args: unknown[]) {
    for (const listener of this.anyListeners) {
      try {
        listener(eventName, args[0]);
      } catch (error) {
        console.error("[runtime-host] event tap failed:", error);
      }
    }
    return super.emit(eventName, ...args);
  }
}
type ExecutionPlacementBridgeModule = typeof import("./execution-placement-bridge.js");
let loadedPlacementBridgeModule: ExecutionPlacementBridgeModule | null = null;
const loadPlacementBridgeModule = async (): Promise<ExecutionPlacementBridgeModule> =>
  (loadedPlacementBridgeModule ??= await import("./execution-placement-bridge.js"));

const isCloudScheduleId = (id: string): boolean => id.startsWith("sch-");

const placementUnavailable = (error: unknown) =>
  loadedPlacementBridgeModule
    ? !(error instanceof loadedPlacementBridgeModule.PlacementRouteError) || error.retryable
    : !(error instanceof Error && error.name === "PlacementRouteError") ||
      (error as { retryable?: unknown }).retryable === true;
const placementRefusedMessage = (error: unknown) =>
  error instanceof Error &&
  (error.name === "PlacedChatTooLargeError" ||
    (error.name === "PlacementRouteError" &&
      ((error as { status?: unknown }).status === 400 || (error as { status?: unknown }).status === 413)));
export class StellaRuntimeHost {
  options: StellaRuntimeHostOptions;
  workerMode: "child" | "inproc" = "child";
  events = new HostEvents();
  workerController: RuntimeWorkerLifecycleController;
  workerHealthCache: WorkerHealthSnapshot | null = null;
  schedulerService: LocalSchedulerService | null = null;
  schedulerInitPromise: Promise<LocalSchedulerService | null> | null = null;
  schedulerStartTimer: HostTimerHandle | null = null;
  schedulerGeneration = 0;
  schedulerRetryAttempt = 0;
  schedulerSubscription: (() => void) | null = null;
  cloudScheduleUnsubscribe: (() => void) | null = null;
  cloudSchedules: CloudSchedules | null = null;
  workerPhase: WorkerPhase = WORKER_CURRENT;
  staleWorkerQuiescencePollFiber: Fiber.Fiber<void, never> | null = null;
  private restartTryAt = 0;
  reloadQueue: Promise<void> = Promise.resolve();
  configCache: RuntimeConfigureParams = {};
  deviceIdentity:
    | (HostDeviceIdentity & { supersededDeviceId?: string })
    | null = null;
  workerGeneration = 0;
  staleWorkerFrameDrops = 0;
  started = false;
  hostReady = false;
  hostBackendClient: BackendClientLease | null = null;
  hostBackendClientUrl: string | null = null;
  hostAuthTokenForcePromise: Promise<string> | null = null;
  deviceSuccessionClaimPromise: Promise<void> | null = null;
  hostAccountServicesKey: string | null = null;
  private placementOwnerScope: string | null = null;
  hostExecutionPlacementBridge: ExecutionPlacementBridge | null = null;
  hostExecutionPlacementSyncQueue: Promise<void> = Promise.resolve();
  hostExecutionPlacementRetryTimer: HostTimerHandle | null = null;
  hostExecutionPlacementRetryAttempt = 0;
  hostExecutionPlacementOffReason: string | null = null;
  placedDispatchByRunId = new Map<string, PlacedDispatch>();
  placements = new ConversationPlacements();
  untakenAnswers = new Set<string>();
  claudeCodeLogin: { fableUsesCredits?: boolean; plan?: ClaudeLoginPlan; signedIn: boolean; at: number; pending?: Promise<void>; outStrike?: boolean } = { signedIn: false, at: 0 };
  planLogins: { providers: string[]; chatGptPlanType?: string; at: number; pending?: Promise<void>; outStrike?: string[] } = { providers: [], at: 0 };
  /** Load and free disk as last sent with this computer's presence, and the timer that resends them on a change. */
  private machineSent: MachineLoad | undefined;
  private machineWatch: HostTimerHandle | undefined;
  alwaysOnChoice: { client: BackendClient; choice: AlwaysOnChoice | null; stop(): void } | null = null;
  pendingDestinationHandoffs = new Map<string, { canceled: boolean }>();
  hostDatabase: SqliteConnection | null = null;
  heldPresenceSockets: HeldPresenceSockets | null = null;
  placementResume: PlacementSleepResume | undefined;
  hostExecutionPlacementSyncing = 0;
  constructor(options: StellaRuntimeHostOptions) {
    this.options = options;
    if (options.initialConfig) this.configCache = { ...options.initialConfig };
    this.placementResume = options.sleepResume?.placement as PlacementSleepResume | undefined;
    if (options.hostHeldPresence !== undefined) {
      this.heldPresenceSockets = new HeldPresenceSockets(async (op) => {
        const handler = this.options.hostHandlers.presenceSocket;
        if (!handler) throw new Error("This app cannot hold presence sockets.");
        await handler(op);
      }, options.hostHeldPresence);
      this.heldPresenceSockets.onHolderChanged = (hostHolds) => {
        if (hostHolds) this.hostExecutionPlacementBridge?.rehomeSocket();
      };
    }
    if (options.workerMode === "inproc") {
      setLentAiFront(async (registration) => {
        const handler = this.options.hostHandlers.lentAiFront;
        if (!handler) return false;
        const fronted = await handler(registration);
        return Boolean(fronted && typeof fronted === "object" && "url" in fronted);
      });
    }
    for (const [name, call] of Object.entries(appServiceCalls)) {
      (this as unknown as Record<string, unknown>)[name] = (...args: unknown[]) =>
        call({ ...this.options, host: this as never }, ...args);
    }
    this.workerMode = this.options.workerMode === "inproc" ? "inproc" : "child";
    const onWorkerRpcError = (error: unknown) => {
      console.error("[runtime-host] worker RPC error:", error);
    };
    const createConnectionAsync =
      this.workerMode === "inproc"
        ? buildInprocConnectionFactory(this.options.inprocWorker!.attach, {
            onError: onWorkerRpcError,
          })
        : async (workerEntryPath: string) => {
            const { buildStdioConnectionFactory } = await import("./stdio-connection.js");
            return await buildStdioConnectionFactory({
              ...(process.env.STELLA_BUN_PATH?.trim()
                ? { bunBinaryPath: process.env.STELLA_BUN_PATH.trim() }
                : {}),
              onError: onWorkerRpcError,
            })(workerEntryPath);
          };
    this.workerController = new RuntimeWorkerLifecycleController({
      workerEntryPath: resolveDefaultWorkerEntryPath(this.options),
      isHostStarted: () => this.started,
      killWorkerOnStop: this.workerMode === "inproc" ? () => false : () => true,
      createConnectionAsync,
      initializeConnection: async (connection) => {
        const fencedPeer = this.fenceWorkerPeer(connection.peer);
        this.registerHostHandlers(fencedPeer);
        this.registerNotifications(fencedPeer);
        const initializeResult = await connection.peer.request<{
          protocolVersion?: string;
        }>(
          METHOD_NAMES.INTERNAL_WORKER_INITIALIZE,
          this.buildWorkerInitializationState(),
        );
        if (
          initializeResult.protocolVersion !== STELLA_RUNTIME_PROTOCOL_VERSION
        ) {
          throw new Error(
            `Runtime worker protocol mismatch: host=${STELLA_RUNTIME_PROTOCOL_VERSION} worker=${initializeResult.protocolVersion ?? "unknown"}.`,
          );
        }
        if (Object.keys(this.configCache).length > 0) {
          await connection.peer.request(
            METHOD_NAMES.INTERNAL_WORKER_CONFIGURE,
            this.configCache,
          );
        }
      },
      onConnectionStarted: async (connection) => {
        this.workerGeneration += 1;
        getFileLogger()?.process("host.worker-connected", {
          pid: connection.pid,
          generation: this.workerGeneration,
          attached: connection.attachedToExistingWorker === true,
        });
        this.workerHealthCache = await this.workerController.getHealth({
          ensureWorker: false,
        });
        try {
          await this.evaluateWorkerStalenessOnConnect(connection);
        } catch (error) {
          console.warn(
            "[runtime-host] Worker staleness handshake failed:",
            (error as Error).message,
          );
        }
        this.events.emit("runtime-ready", await this.buildHealthSnapshot(this.workerHealthCache));
      },
      onUnexpectedExit: async () => {
        getFileLogger()?.error("host.worker-unexpected-exit", {
          generation: this.workerGeneration,
        });
        this.workerHealthCache = null;
        if (this.started) {
          this.events.emit("runtime-ready", await this.buildHealthSnapshot(this.workerHealthCache));
        }
      },
      onAfterStop: async (reason) => {
        if (reason !== "idle") {
          getFileLogger()?.process("host.worker-stopped", { reason });
        }
        this.workerHealthCache = null;
        if (this.started) {
          this.events.emit("runtime-reloading", { reason: `worker-${reason}` });
          this.events.emit("runtime-ready", await this.buildHealthSnapshot(this.workerHealthCache));
        }
      },
      onStateChange: (_state) => {
        if (_state === "idle" && !this.workerController.getConnection()) {
          this.workerHealthCache = null;
        }
      },
      fetchHealth: async (connection) => {
        const snapshot =
          await connection.peer.request<WorkerHealthSnapshot | null>(
            METHOD_NAMES.INTERNAL_WORKER_HEALTH,
          );
        this.workerHealthCache = snapshot;
        return snapshot;
      },
    });
  }
  transitionWorker(event: WorkerPhaseEvent): boolean {
    const next = transitionWorkerPhase(this.workerPhase, event);
    if (next === this.workerPhase) return false;
    this.workerPhase = next;
    return true;
  }
  async requestRuntimeRestart(options?: unknown) {
    const now = Boolean(options && typeof options === "object" && (options as { now?: unknown }).now === true);
    this.transitionWorker({ type: "requested", now });
    this.restartTryAt = 0;
    getFileLogger()?.process("host.worker-restart-requested", { now });
    void this.flushWorkerRestart();
    return { ok: true, now };
  }
  /**
   * An update changed only the runtime's extensions (`packages/runtime/extensions/`), whose files the updater has
   * already put where this runtime reads them: load them again in place, between tool calls, without restarting
   * anything. Extensions are read from disk, never compiled into the worker, so its build stamp stays as it is. A
   * part that fails to load keeps the running extensions and says why (`mode: "declined"`); the updater then takes
   * the change back. Never restarts the worker. (Workers from before this answered the same call with a reload too.)
   */
  async applyRuntimeChanges(paths: unknown, _options?: unknown) {
    const changed = Array.isArray(paths)
      ? paths.filter((entry): entry is string => typeof entry === "string")
      : [];
    const startedAt = Date.now();
    let result:
      | { reloaded: true; extensionsPath: string; tools: number; ms: number }
      | { reloaded: false; reason: string; loadFailed?: boolean };
    try {
      result = await this.requestWorker(
        METHOD_NAMES.INTERNAL_WORKER_RELOAD_EXTENSIONS,
        {},
        { ensureWorker: false, recordActivity: false },
      );
    } catch (error) {
      result = { reloaded: false, reason: error instanceof Error ? error.message : String(error), loadFailed: false };
    }
    if (result.reloaded) {
      getFileLogger()?.process("host.runtime-extensions-reloaded", {
        files: changed.length,
        tools: result.tools,
        ms: Date.now() - startedAt,
      });
      return { mode: "swap" as const, reloaded: changed.length, extensionsPath: result.extensionsPath, ms: Date.now() - startedAt };
    }
    getFileLogger()?.process("host.runtime-extensions-declined", { reason: result.reason, loadFailed: result.loadFailed === true });
    return { mode: "declined" as const, reason: result.reason, loadFailed: result.loadFailed === true };
  }
  getRuntimeControlPaths() {
    return resolveRuntimePaths(this.options.inprocWorker?.controlRoot ?? this.options.initializeParams.stellaAppDir);
  }
  async markPendingWorkerRestart(reason: string) {
    const detected = { reason, detectedAtMs: Date.now() };
    this.transitionWorker({ type: "stale", record: detected });
    const record = staleRecordOf(this.workerPhase) ?? detected;
    getFileLogger()?.process("host.worker-restart-pending", { reason });
    console.warn(
      `[runtime-host] Runtime update pending (${reason}); the worker will restart and resume current tasks.`,
    );
    const persistExit = await hostRuntime.runPromiseExit(
      persistPendingWorkerRestartFlag(this.getRuntimeControlPaths(), record),
    );
    if (Exit.isFailure(persistExit)) {
      console.warn(
        "[runtime-host] Failed to persist pending worker restart flag:",
        (Cause.squash(persistExit.cause) as Error).message,
      );
    }
    this.startStaleWorkerQuiescencePoll();
    if (this.started) {
      this.events.emit("runtime-ready", await this.health());
    }
  }
  async clearPendingWorkerRestart() {
    this.stopStaleWorkerQuiescencePoll();
    this.transitionWorker({ type: "stale_cleared" });
    await hostRuntime.runPromise(
      clearPendingWorkerRestartFlag(this.getRuntimeControlPaths()),
    );
  }
  startStaleWorkerQuiescencePoll() {
    if (this.staleWorkerQuiescencePollFiber) return;
    this.staleWorkerQuiescencePollFiber = hostRuntime.runFork(
      quiescencePollEffect(() => this.flushWorkerRestart(), NOW_RESTART_RETRY_MS),
    );
  }
  stopStaleWorkerQuiescencePoll() {
    const fiber = this.staleWorkerQuiescencePollFiber;
    if (!fiber) return;
    this.staleWorkerQuiescencePollFiber = null;
    hostRuntime.runFork(Fiber.interrupt(fiber));
  }
  async evaluateWorkerStalenessOnConnect(_connection: WorkerConnection) {
    if (this.workerMode === "child") {
      return;
    }
    if (
      this.workerPhase.kind === "current" &&
      !this.staleWorkerQuiescencePollFiber &&
      !existsSync(this.getRuntimeControlPaths().pendingWorkerRestartFile)
    ) {
      return;
    }
    await this.clearPendingWorkerRestart();
  }
  async checkRuntimeStaleness() {
    if (this.workerMode !== "inproc" || !this.started) return;
    const verdict = await hostRuntime.runPromise(
      evaluateWorkerStaleness({
        attachedToExistingWorker: true,
        paths: this.getRuntimeControlPaths(),
        workerEntryPath: resolveDefaultWorkerEntryPath(this.options),
      }),
    );
    if (
      !verdict.stale ||
      (verdict.reason === "pending-restart-flag" &&
        this.workerPhase.kind !== "current")
    ) {
      return;
    }
    getFileLogger()?.process("host.runtime-stale-detected", {
      reason: verdict.reason,
    });
    await this.markPendingWorkerRestart(verdict.reason);
  }
  private async readyToReplaceWorker(now: boolean): Promise<boolean> {
    const worker = this.options.inprocWorker;
    if (worker) {
      if (this.hostExecutionPlacementBridge?.hasNonResumableWork()) return false;
      if (performance.now() < this.restartTryAt) return false;
      // Holds new tool calls until this worker is replaced (restartProcess) or the restart is deferred (released below).
      for (const step of ["check", "retire"] as const) {
        const blockers = await worker.updateBlockers(step);
        if (blockers.length === 0) continue;
        if (blockers.includes("tool-calls")) this.restartTryAt = performance.now() + RESTART_AGAIN_MS;
        return false;
      }
      return true;
    }
    const health = await this.getWorkerHealth({ ensureWorker: false });
    return health != null && !(now ? isWorkerReplyingForRestart(health) : isWorkerBusyForRestart(health));
  }
  hasPendingWorkerRestartIntent() {
    return this.workerPhase.kind !== "current";
  }
  async flushWorkerRestart() {
    if (!this.started) return;
    if (!this.transitionWorker({ type: "check_started" })) return;
    let idle = false;
    try {
      idle = await this.readyToReplaceWorker(restartsNow(this.workerPhase)).catch(() => false);
    } finally {
      this.transitionWorker({ type: "check_finished" });
    }
    if (!idle) {
      if (this.started && this.hasPendingWorkerRestartIntent()) this.startStaleWorkerQuiescencePoll();
      return;
    }
    this.executeWorkerRestart();
  }
  executeWorkerRestart() {
    if (!this.transitionWorker({ type: "restart_started" })) return;
    const phase = this.workerPhase;
    if (phase.kind !== "restarting") return;
    const reason = restartReason(phase.intent);
    const now = phase.intent.now;
    this.reloadQueue = this.reloadQueue
      .catch(() => undefined)
      .then(async () => {
        let restarted = false;
        try {
          if (!this.started) return;
          getFileLogger()?.process("host.worker-restart", { reason, now });
          console.warn(`[runtime-host] Restarting runtime worker (${reason}).`);
          restarted = (await this.restartWorker(reason, { now })).ok;
        } finally {
          if (!restarted) this.options.inprocWorker?.releaseUpdate?.();
          this.transitionWorker({
            type: restarted ? "restart_finished" : "restart_deferred",
          });
          if (this.workerPhase.kind === "wanted") {
            if (restarted) {
              forkDelayed(0, () => {
                void this.flushWorkerRestart();
              });
            } else {
              this.startStaleWorkerQuiescencePoll();
            }
          } else if (this.workerPhase.kind === "current") {
            this.stopStaleWorkerQuiescencePoll();
          }
          if (this.started) {
            void this.health().then((snapshot) => {
              this.events.emit("runtime-ready", snapshot);
            });
          }
        }
      });
  }
  getConfiguredHostAuthToken() {
    return this.configCache.authToken?.trim() || null;
  }
  getConfiguredHostBackendUrl() {
    const value = (
      this.configCache.backendUrl ??
      process.env.STELLA_BACKEND_URL ??
      ""
    )
      .trim()
      .replace(/\/+$/, "");
    return /^https?:\/\//.test(value) ? value : null;
  }
  disposeHostBackendClient() {
    this.alwaysOnChoice?.stop();
    this.alwaysOnChoice = null;
    this.hostBackendClient?.release();
    this.hostBackendClient = null;
    this.hostBackendClientUrl = null;
  }
  async forceHostAuthToken(): Promise<string> {
    if (this.hostAuthTokenForcePromise) {
      return await this.hostAuthTokenForcePromise;
    }
    const previous = this.getConfiguredHostAuthToken();
    const previousExpiry = backendTokenExpiryMs(previous);
    const attempt = (async () => {
      const refreshed =
        await this.options.hostHandlers.requestRuntimeAuthRefresh?.({
          source: "subscription",
        });
      const minted = refreshed?.authenticated
        ? refreshed.token?.trim() || null
        : null;
      const next = minted ?? this.getConfiguredHostAuthToken();
      const nextExpiry = backendTokenExpiryMs(next);
      if (
        !next ||
        next === previous ||
        (previousExpiry !== null &&
          nextExpiry !== null &&
          nextExpiry <= previousExpiry)
      ) {
        throw new Error("Stella could not mint a newer cloud token.");
      }
      return next;
    })();
    this.hostAuthTokenForcePromise = attempt;
    try {
      return await attempt;
    } finally {
      if (this.hostAuthTokenForcePromise === attempt) {
        this.hostAuthTokenForcePromise = null;
      }
    }
  }
  ensureHostBackendClient() {
    const baseUrl = this.getConfiguredHostBackendUrl();
    if (!baseUrl) {
      this.disposeHostBackendClient();
      return null;
    }
    if (this.hostBackendClient && this.hostBackendClientUrl === baseUrl) {
      return this.hostBackendClient.client;
    }
    this.disposeHostBackendClient();
    this.hostBackendClient = leaseBackendClient({
      baseUrl,
      getToken: async (options) => {
        const token = options?.force
          ? await this.forceHostAuthToken()
          : this.getConfiguredHostAuthToken() || null;
        if (isOtherAccounts(token)) {
          throw new BackendRequestError({ code: "UNAUTHENTICATED", message: OTHER_ACCOUNT_MESSAGE, retryable: false, reason: "account_changed" });
        }
        return token;
      },
    });
    this.hostBackendClientUrl = baseUrl;
    return this.hostBackendClient.client;
  }
  resubscribeCloudSchedules() {
    this.cloudScheduleUnsubscribe?.();
    this.cloudScheduleUnsubscribe = null;
    const key = this.hostAccountServicesKey;
    if (!this.schedulerService || !key) return;
    this.followCopiedChats();
    void this.getCloudSchedulesAsync().then((schedules) => {
      if (!this.schedulerService || this.hostAccountServicesKey !== key) return;
      this.cloudScheduleUnsubscribe?.();
      this.cloudScheduleUnsubscribe = schedules.subscribe(() => {
        this.events.emit("schedule-updated", undefined);
      });
    });
  }
  private scheduleAccount(): string | null | undefined {
    if (this.configCache.hasConnectedAccount === false) return null;
    return accountOfToken(this.getConfiguredHostAuthToken()) ?? undefined;
  }
  /** Whose sign-in it is, null for nobody, undefined while that isn't known. */
  private accountHere(): string | null | undefined {
    const { account, hasConnectedAccount } = this.configCache;
    return accountOfToken(this.getConfiguredHostAuthToken()) ?? (account === undefined && hasConnectedAccount === false ? null : account);
  }
  private tellSchedulerAccount() {
    this.schedulerService?.setAccount(this.scheduleAccount());
  }
  /** A switch while waiting for the scheduler or cloud must not give the new person the previous list or reply. */
  private async asScheduleOwner<T>(run: () => Promise<T>): Promise<T> {
    const account = this.scheduleAccount();
    const caller = currentWorkAccount();
    if (caller !== undefined && caller !== account) throw new OtherAccountError();
    const answer = await inWorkAs(account ?? undefined, run);
    if (account !== this.scheduleAccount()) throw new OtherAccountError();
    return answer;
  }
  private movingSchedules: Promise<void> = Promise.resolve();
  private readonly refusedSchedules = new Set<string>();
  /** Schedules made before signing in follow the chat they were made in, once all of it is in the account. */
  followCopiedChats(justCopied?: string) {
    this.movingSchedules = this.movingSchedules
      .then(async () => {
        // Just copied, the account may still have to say that the chat is its own.
        for (const wait of justCopied ? [0, 5_000, 20_000] : [0]) {
          if (wait) await hostRuntime.runPromise(Effect.sleep(wait));
          const scheduler = this.schedulerService;
          const key = this.hostAccountServicesKey;
          const there = () => this.hostAccountServicesKey === key && this.schedulerService === scheduler && this.configCache.cloudSyncEnabled === true;
          const account = this.scheduleAccount();
          if (!scheduler || !key || !account || !there()) return;
          const conversationIds = scheduler.chatsWithSchedules();
          if (conversationIds.length === 0 || (justCopied && !conversationIds.includes(justCopied))) return;
          const copied = await this.requestWorker<Record<string, string>>(
            METHOD_NAMES.INTERNAL_WORKER_PI_CHAT,
            { op: "copiedChats", conversationIds },
            { ensureWorker: true, recordActivity: false },
          );
          if (justCopied && !copied[justCopied]) continue;
          if (Object.keys(copied).length === 0) return;
          const { moveSchedules } = await import("./move-schedules.js");
          const cloud = await this.getCloudSchedulesAsync();
          return await inWorkAs(account, () => moveSchedules(scheduler, cloud, copied, account, this.refusedSchedules, there));
        }
      })
      .catch((error) => console.warn("[schedules] couldn't move this computer's schedules to the account", error));
  }
  async claimDeviceIdentitySuccession(): Promise<void> {
    const previousDeviceId = this.deviceIdentity?.supersededDeviceId;
    const deviceId = this.deviceIdentity?.deviceId;
    if (!previousDeviceId || !deviceId || previousDeviceId === deviceId) {
      return;
    }
    if (this.deviceSuccessionClaimPromise) {
      return await this.deviceSuccessionClaimPromise;
    }
    this.deviceSuccessionClaimPromise = this.runDeviceIdentitySuccessionClaim(
      previousDeviceId,
      deviceId,
    );
    try {
      return await this.deviceSuccessionClaimPromise;
    } finally {
      this.deviceSuccessionClaimPromise = null;
    }
  }
  async runDeviceIdentitySuccessionClaim(
    previousDeviceId: string,
    deviceId: string,
  ) {
    const client = this.getConfiguredHostAuthToken()
      ? this.ensureHostBackendClient()
      : null;
    if (!client) {
      return;
    }
    try {
      await client.call("devices.adoptSuccession", {
        previousDeviceId,
        deviceId,
      });
    } catch (error) {
      const code = error instanceof BackendRequestError ? error.code : null;
      if (code !== "CONFLICT" && code !== "BAD_REQUEST") {
        if (
          !(error instanceof BackendRequestError) ||
          error.reason !== "successor_unregistered"
        ) {
          console.warn(
            "[device-identity] Failed to claim device identity succession; will retry.",
            error,
          );
        }
        return;
      }
    }
    await this.options.hostHandlers
      .clearSupersededDeviceId?.()
      .catch(() => undefined);
    if (this.deviceIdentity) {
      delete this.deviceIdentity.supersededDeviceId;
    }
  }
  async syncHostExecutionPlacement() {
    this.hostExecutionPlacementSyncing += 1;
    const operation = this.hostExecutionPlacementSyncQueue.then(() =>
      // What it starts outlives the work that may have asked for it.
      inWorkAs(undefined, () => this.syncHostExecutionPlacementNow()),
    );
    this.hostExecutionPlacementSyncQueue = operation.then(
      () => undefined,
      () => undefined,
    );
    try {
      return await operation;
    } finally {
      this.hostExecutionPlacementSyncing -= 1;
    }
  }
  scheduleHostExecutionPlacementRetry() {
    if (this.hostExecutionPlacementRetryTimer) return;
    const attempt = this.hostExecutionPlacementRetryAttempt++;
    const base = Math.min(60_000, 1_000 * 2 ** Math.min(attempt, 6));
    const delay = base / 2 + Math.random() * (base / 2);
    this.hostExecutionPlacementRetryTimer = forkDelayed(delay, () => {
      this.hostExecutionPlacementRetryTimer = null;
      void this.syncHostExecutionPlacement().catch((error) =>
        console.warn("[execution-placement] Desktop placement bridge retry failed.", error),
      );
    });
  }
  cancelHostExecutionPlacementRetry() {
    if (this.hostExecutionPlacementRetryTimer) {
      this.hostExecutionPlacementRetryTimer.cancel();
      this.hostExecutionPlacementRetryTimer = null;
    }
  }
  async syncHostExecutionPlacementNow() {
    this.cancelHostExecutionPlacementRetry();
    const eligibility = {
      started: this.started,
      hostReady: this.hostReady,
      deviceIdentity: this.deviceIdentity,
      hasDatabase: Boolean(this.hostDatabase),
      hasConnectedAccount: this.configCache.hasConnectedAccount,
      cloudSyncEnabled: this.configCache.cloudSyncEnabled,
      authToken: this.getConfiguredHostAuthToken(),
      backendUrl: this.getConfiguredHostBackendUrl(),
      canSignDeviceInput:
        typeof this.options.hostHandlers.signDeviceInput === "function",
    };
    const eligible = isExecutionPlacementEligible(eligibility);
    if (!eligible && this.placementResume) {
      const stale = this.placementResume;
      this.placementResume = undefined;
      if (stale.socket) this.heldPresenceSockets?.discard(stale.socket.id, "presence_ineligible");
      getFileLogger()?.process("placement.resume-discarded", { reason: "ineligible" });
    }
    if (!eligible) {
      const missing = executionPlacementMissing(eligibility).join(",");
      if (this.hostExecutionPlacementBridge || this.hostExecutionPlacementOffReason !== missing) {
        getFileLogger()?.process("placement.bridge-off", {
          missing,
          wasRunning: Boolean(this.hostExecutionPlacementBridge?.isRunning),
        });
      }
      this.hostExecutionPlacementOffReason = missing;
    }
    const ownerScope = resolveJwtOwnerScope(eligibility.authToken);
    const client = eligible ? this.ensureHostBackendClient() : null;
    if (
      this.hostExecutionPlacementBridge &&
      client &&
      this.placementOwnerScope === ownerScope &&
      this.hostExecutionPlacementBridge.client === client &&
      this.hostExecutionPlacementBridge.isRunning
    ) {
      return;
    }
    const previous = this.hostExecutionPlacementBridge;
    this.hostExecutionPlacementBridge = null;
    if (previous) {
      try {
        await previous.stop();
      } catch (error) {
        this.hostExecutionPlacementBridge = previous;
        this.scheduleHostExecutionPlacementRetry();
        throw error;
      }
    }
    if (!eligible || !client || !this.hostDatabase) {
      this.hostExecutionPlacementRetryAttempt = 0;
      return;
    }
    const {
      createExecutionPlacementBridge,
      placementLocalAgentThreadId,
      placementLocalChatRunId,
    } = await loadPlacementBridgeModule();
    const {
      placementAttachmentPaths,
      resolvePlacementAttachments,
    } = await import("./placement-attachments.js");
    this.hostExecutionPlacementOffReason = null;
    getFileLogger()?.process("placement.bridge-start", {
      replacing: Boolean(previous),
    });
    const placementResume = this.placementResume;
    this.placementResume = undefined;
    const bridge = createExecutionPlacementBridge({
      ...(this.heldPresenceSockets ? { socketHolder: this.heldPresenceSockets } : {}),
      ...(placementResume ? { resume: placementResume } : {}),
      principal: placementPrincipal(this.getConfiguredHostBackendUrl(), this.getConfiguredHostAuthToken()),
      client,
      database: this.hostDatabase,
      deviceIdentity: this.deviceIdentity!,
      signPresenceProof: async (message, hybrid) => {
        const signed = await this.options.hostHandlers.signDeviceInput!(
          message,
          hybrid ? { hybrid: true } : undefined,
        );
        if (
          !signed ||
          typeof signed.signature !== "string" ||
          !signed.signature ||
          typeof signed.alg !== "string"
        ) {
          throw new Error("Stella device signing returned no signature.");
        }
        return {
          alg: signed.alg,
          signature: signed.signature,
          ...(typeof signed.publicKey === "string" ? { publicKey: signed.publicKey } : {}),
        };
      },
      appVersion: "stella-desktop-v2",
      deviceName: hostname().trim().slice(0, 96) || undefined,
      platform: process.platform,
      getAuthToken: () => this.getConfiguredHostAuthToken(),
      refreshAuthToken: () => this.forceHostAuthToken(),
      onRegistered: () => {
        void this.claimDeviceIdentitySuccession();
      },
      onRemoteExecutionRequest: (request) => {
        void Promise.resolve(
          this.options.hostHandlers.notifyRemoteExecutionRequest?.(request),
        ).catch((error) =>
          console.warn(
            "[execution-placement] the remote execution prompt could not be shown.",
            error,
          ),
        );
      },
      serveDeviceRequest: async (request) => {
        if (request.method === "linkedFile.read") {
          if (!ownerScope || !eligibility.backendUrl || !eligibility.deviceIdentity) {
            return { ok: false, code: "forbidden", message: "Sign in to open linked files." };
          }
          return serveLinkedFile(request, {
            stellaDataDir: this.options.initializeParams.stellaDataDirPath,
            baseUrl: eligibility.backendUrl,
            deviceId: eligibility.deviceIdentity.deviceId,
            ownerScope,
          }, () => this.hostExecutionPlacementBridge === bridge && bridge.isRegistered &&
            this.configCache.hasConnectedAccount === true && this.configCache.cloudSyncEnabled === true &&
            this.getConfiguredHostBackendUrl() === eligibility.backendUrl &&
            resolveJwtOwnerScope(this.getConfiguredHostAuthToken()) === ownerScope);
        }
        if (request.method === "mcp.listTools" || request.method === "mcp.callTool") {
          if (request.mobileDeviceId !== DEVICE_REQUEST_CLOUD_ASKER) {
            return {
              ok: false,
              code: "forbidden",
              message: "Only Stella's cloud reaches this computer's MCP servers.",
            };
          }
          try {
            const value = await this.requestWorker(
              METHOD_NAMES.INTERNAL_WORKER_MCP_DEVICE_REQUEST,
              { method: request.method, params: request.params },
              { ensureWorker: true, recordActivity: true },
            );
            return {
              ok: true,
              contentType: "application/json",
              bodyBase64: Buffer.from(JSON.stringify(value ?? null), "utf8").toString("base64"),
            };
          } catch (error) {
            const message =
              error instanceof Error && error.message.trim()
                ? error.message.trim().slice(0, 500)
                : "This computer could not run that MCP request.";
            return {
              ok: false,
              code: /isn't on this computer|is not on this computer/u.test(message)
                ? "not_found"
                : "failed",
              message,
            };
          }
        }
        if (request.method === "schedules.check") {
          if (request.mobileDeviceId !== DEVICE_REQUEST_CLOUD_ASKER) {
            return { ok: false, code: "forbidden", message: "Only Stella's cloud runs a watch's check on this computer." };
          }
          const answer = await this.runCloudWatchCheck(request.params);
          return {
            ok: true,
            contentType: "application/json",
            bodyBase64: Buffer.from(JSON.stringify(answer), "utf8").toString("base64"),
          };
        }
        if (
          request.method === "savedValues.release" &&
          request.mobileDeviceId !== DEVICE_REQUEST_CLOUD_ASKER
        ) {
          return {
            ok: false,
            code: "forbidden",
            message: "Only Stella's cloud asks this computer for a saved value.",
          };
        }
        if (
          isDeviceClaudeLoginRequestMethod(request.method) &&
          request.mobileDeviceId !== DEVICE_REQUEST_CLOUD_ASKER
        ) {
          return {
            ok: false,
            code: "forbidden",
            message: "Only Stella's cloud starts a Claude sign-in on this computer.",
          };
        }
        const serve = this.options.hostHandlers.serveDeviceRequest;
        if (typeof serve !== "function") {
          return {
            ok: false,
            code: "failed",
            message: "This computer can't answer phone requests.",
          };
        }
        return await serve(request);
      },
      getAvailability: async () => {
        const platformCapabilities: ExecutionPlacementAvailability["capabilities"] =
          process.platform === "darwin" || process.platform === "win32"
            ? ["computer-use"]
            : [];
        const [claudeCode, chatGpt, antigravity] = await Promise.all([
          this.claudeCodeSignedIn(),
          this.chatGptSignedIn(),
          this.antigravityHere(),
        ]);
        const topTierPlans = topTierPlansFrom({
          claude: claudeCode ? this.claudeCodeLogin.plan : null,
          chatGptPlanType: chatGpt ? this.planLogins.chatGptPlanType : null,
          googleTier: antigravity?.tier,
        });
        const alwaysOn = topTierPlans.length > 0 && this.accountAlwaysOnChoice() === "on";
        const machine = this.machineNow();
        return {
          ready: Boolean(
            this.started &&
              this.hostReady &&
              this.configCache.hasConnectedAccount &&
              this.configCache.cloudSyncEnabled,
          ),
          capabilities: [
            "chat",
            "agent",
            "local-files",
            "attachments",
            ...platformCapabilities,
            "engine-sign-ins",
            "email-page",
            "chat-failover",
            "agent-model-switch",
            "memory-layout-2",
            ...(this.stellaOnOwnPlan({ claudeCode, chatGpt, antigravity: Boolean(antigravity) }) ? (["upkeep"] as const) : []),
            ...(claudeCode ? (["claude-code"] as const) : []),
            ...(claudeCode && this.claudeCodeLogin.fableUsesCredits ? (["claude-fable-on-credits"] as const) : []),
            ...(chatGpt ? (["chatgpt"] as const) : []),
            ...(antigravity ? (["antigravity"] as const) : []),
            ...(alwaysOn ? ([ALWAYS_ON_CAPABILITY] as const) : []),
          ],
          ...(antigravity && antigravity.models.length > 0 ? { antigravityModels: antigravity.models } : {}),
          ...(topTierPlans.length > 0 ? { topTierPlans } : {}),
          ...(machine ? { machine } : {}),
        };
      },
      runExecution: async ({ dispatch, payload, ownerGeneration, returnable, earlierModel }) => {
        const prompt =
          typeof payload.prompt === "string" ? payload.prompt.trim() : "";
        const contextOnly =
          dispatch.kind === "chat" &&
          (Boolean(
            payload.context &&
              typeof payload.context === "object" &&
              typeof (payload.context as { text?: unknown }).text === "string" &&
              (payload.context as { text: string }).text.trim(),
          ) ||
            placementAttachmentPaths(payload).length > 0);
        if (!prompt && !contextOnly) {
          return {
            status: "error",
            error: "The accepted execution payload did not contain a prompt.",
          };
        }
        const userMessageEventId =
          typeof payload.userMessageEventId === "string" &&
          payload.userMessageEventId.trim()
            ? payload.userMessageEventId.trim()
            : dispatch.dispatchId;
        const attachments = await resolvePlacementAttachments({
          paths: placementAttachmentPaths(payload),
          resolveBatch: async (paths) => (await client.call("drive.fileUrls", { paths: [...paths] })).files,
          resolve: async (path) => await client.call("drive.fileUrl", { path }),
          onSkipped: (path, error) =>
            console.warn(
              `[execution-placement] attachment ${path} could not be resolved from the drive.`,
              error,
            ),
        });
        if (dispatch.kind === "agent") {
          const description =
            typeof payload.description === "string" &&
            payload.description.trim()
              ? payload.description.trim()
              : prompt.slice(0, 160);
          const remoteThreadId =
            typeof payload.threadId === "string" && payload.threadId.trim()
              ? payload.threadId.trim()
              : null;
          const requestedModel =
            typeof payload.model === "string" && payload.model.trim()
              ? payload.model.trim()
              : null;
          const lineage = readAgentLineage(payload.lineage);
          const result = await this.requestWorker<{
            status: string;
            finalText?: string;
            error?: string;
            stopped?: boolean;
            waitingFor?: string;
            wakers?: string[];
            finished?: true;
            starterAnswered?: string[];
          }>(
            METHOD_NAMES.INTERNAL_WORKER_RUN_BLOCKING_AGENT,
            {
              conversationId: dispatch.conversationId,
              description,
              prompt,
              agentType: "general",
              ...(requestedModel ? { requestedModel } : {}),
              ...(earlierModel !== undefined ? { earlierModel } : {}),
              ...(lineage ? { lineage } : {}),
              ...(remoteThreadId
                ? {
                    threadId: remoteThreadId,
                    executionId: placementLocalAgentThreadId(
                      dispatch.dispatchId,
                    ),
                    remoteThreadId,
                  }
                : {
                    threadId: placementLocalAgentThreadId(dispatch.dispatchId),
                  }),
              ...(attachments.length > 0 ? { attachments } : {}),
              ...(payload.scheduled === true ? { scheduled: true as const } : {}),
              ...(payload.owesStarter === true ? { owesStarter: true as const } : {}),
              ...(typeof payload.clientMsgId === "string" &&
              payload.clientMsgId.trim()
                ? { inputId: payload.clientMsgId.trim() }
                : {}),
            },
            {
              ensureWorker: true,
              recordActivity: true,
              retryOnceOnDisconnect: false,
              rpc: AGENT_RUN_RPC_OPTIONS,
            },
          );
          if (result.status === "ok") {
            return {
              status: "ok",
              finalText: result.finalText,
              ...(result.waitingFor ? { waitingFor: result.waitingFor } : {}),
              ...(result.waitingFor && result.wakers?.length ? { wakers: result.wakers } : {}),
              ...(result.finished ? { finished: true as const } : {}),
              ...(Array.isArray(result.starterAnswered) && result.starterAnswered.length > 0
                ? { starterAnswered: result.starterAnswered.filter((id) => typeof id === "string").slice(-200) }
                : {}),
            };
          }
          if (result.status === "canceled") {
            return {
              status: "canceled",
              error: result.error || "The agent was stopped.",
              ...(result.stopped ? { stopped: true } : {}),
            };
          }
          return {
            status: "error",
            error: result.error || "The local agent failed.",
          };
        }
        const handoff = payload.handoff === true;
        const handoffModel =
          handoff && typeof payload.model === "string" && payload.model.trim()
            ? payload.model.trim()
            : null;
        const scheduled = dispatch.ingress === "schedule";
        const scheduledAgent =
          scheduled &&
          payload.scheduledAgent &&
          typeof payload.scheduledAgent === "object" &&
          typeof (payload.scheduledAgent as { description?: unknown }).description === "string"
            ? (payload.scheduledAgent as { description: string; ownPlan?: unknown; topTier?: unknown; model?: unknown })
            : null;
        if (scheduledAgent) {
          try {
            await this.createBackgroundAgent({
              conversationId: dispatch.conversationId,
              threadId: dispatch.dispatchId,
              description: scheduledAgent.description.trim() || prompt.slice(0, 160),
              prompt,
              scheduled: true,
              ...(scheduledAgent.ownPlan === true ? { ownPlan: true } : {}),
              ...(scheduledAgent.ownPlan === true && scheduledAgent.topTier === true ? { topTier: true } : {}),
              ...(typeof scheduledAgent.model === "string" && scheduledAgent.model.trim() ? { requestedModel: scheduledAgent.model.trim() } : {}),
            });
          } catch (error) {
            if (scheduledAgent.ownPlan !== true) throw error;
            return { status: "error", error: error instanceof Error ? error.message : String(error) };
          }
          return { status: "ok", finalText: "" };
        }
        const userAuthored = !handoff && !scheduled;
        const failover =
          dispatch.requestedTargetMode === "device" &&
          Boolean(dispatch.requestedExecutorDeviceId) &&
          dispatch.requestedExecutorDeviceId !== this.deviceIdentity?.deviceId;
        const result = await this.requestWorker<RuntimeAutomationTurnResult>(
          METHOD_NAMES.INTERNAL_WORKER_RUN_AUTOMATION,
          {
            conversationId: dispatch.conversationId,
            userPrompt: prompt,
            userMessageEventId,
            userAuthoredPrompt: userAuthored,
            ...(scheduled ? { scheduled: true } : {}),
            ...(handoff ? { handoff: true } : {}),
            ...(payload.hidden === true ? { hidden: true } : {}),
            ...(handoffModel ? { model: handoffModel } : {}),
            ...(failover ? { failover: true } : {}),
            ...(failover &&
            typeof payload.brainEpoch === "number" &&
            Number.isSafeInteger(payload.brainEpoch)
              ? { brainEpoch: payload.brainEpoch }
              : {}),
            rejectIfBusy: false,
            executionPlacementRunId: placementLocalChatRunId(
              dispatch.dispatchId,
            ),
            ownerGeneration,
            ...(attachments.length > 0 ? { attachments } : {}),
            ...(userAuthored && payload.context !== undefined
              ? { context: payload.context }
              : {}),
            ...(userAuthored && typeof payload.locale === "string" && payload.locale.trim()
              ? { locale: payload.locale.trim() }
              : {}),
          },
          {
            ensureWorker: true,
            recordActivity: true,
            retryOnceOnDisconnect: false,
            rpc: AGENT_RUN_RPC_OPTIONS,
          },
        );
        if (result.status === "ok") {
          return { status: "ok", finalText: result.finalText };
        }
        if (failover && result.status === "error" && result.code === PI_BRAIN_ELSEWHERE_CODE) {
          if (returnable) return { status: "returned", error: result.error };
          const client = this.getConfiguredHostAuthToken() ? this.ensureHostBackendClient() : null;
          if (client) {
            await client.call("schedules.tellStella", {
              conversationId: dispatch.conversationId,
              noteId: `failover-refused:${dispatch.dispatchId}`,
              text: userAuthored
                ? `[The user sent this while the chat was briefly moving between computers; it was not answered yet:]\n${prompt}`
                : prompt,
            });
            return { status: "ok", finalText: "" };
          }
        }
        return {
          status: "error",
          error: result.error || "The local execution failed.",
        };
      },
      steerExecution: async ({ dispatchId, payload, messageId, text }) => {
        const remoteThreadId =
          typeof payload.threadId === "string" && payload.threadId.trim()
            ? payload.threadId.trim()
            : null;
        const result = await this.requestWorker<{
          delivered?: boolean;
        } | null>(
          METHOD_NAMES.INTERNAL_WORKER_STEER_BLOCKING_AGENT,
          {
            agentId: remoteThreadId ?? placementLocalAgentThreadId(dispatchId),
            text,
            messageId,
          },
          {
            ensureWorker: true,
            recordActivity: true,
            retryOnceOnDisconnect: false,
          },
        );
        return result?.delivered === true;
      },
      deliverAgentMessage: async ({
        threadId,
        messageId,
        text,
        ownerGeneration,
        sender,
        model,
      }) => {
        const result = await this.requestWorker<{
          outcome?: AgentMessageDeviceOutcome;
        } | null>(
          METHOD_NAMES.INTERNAL_WORKER_DELIVER_AGENT_MESSAGE,
          { threadId, text, messageId, ownerGeneration, ...(sender ? { sender } : {}), ...(model ? { model } : {}) },
          {
            ensureWorker: true,
            recordActivity: true,
            retryOnceOnDisconnect: false,
          },
        );
        return result?.outcome ?? "refused";
      },
      stopLocalAgent: async ({ threadId, ownerGeneration, commandId }) => {
        const result = await this.requestWorker<{
          outcome?: AgentStopDeviceOutcome;
          receipt?: AgentStopDeviceReceipt;
        } | null>(
          METHOD_NAMES.INTERNAL_WORKER_STOP_LOCAL_AGENT,
          { threadId, ownerGeneration, commandId },
          {
            ensureWorker: true,
            recordActivity: true,
            retryOnceOnDisconnect: false,
          },
        );
        return {
          outcome: result?.outcome ?? "refused",
          ...(result?.receipt ? { receipt: result.receipt } : {}),
        };
      },
      cancelExecution: async ({
        dispatchId,
        kind,
        conversationId,
        payload,
        stopped,
      }) => {
        if (kind === "agent") {
          const remoteThreadId =
            typeof payload?.threadId === "string" && payload.threadId.trim()
              ? payload.threadId.trim()
              : null;
          const reason = stopped
            ? AGENT_STOP_WIRE_REASON
            : "Canceled by execution placement.";
          const result = remoteThreadId
            ? await this.cancelBlockingLocalAgent(
                remoteThreadId,
                reason,
                placementLocalAgentThreadId(dispatchId),
              )
            : await this.cancelBlockingLocalAgent(
                placementLocalAgentThreadId(dispatchId),
                reason,
              );
          if (result?.canceled !== true) {
            throw new Error(
              "The exact local-agent cancellation was not acknowledged.",
            );
          }
          return;
        }
        const result = await this.cancelPlacementAutomation(
          placementLocalChatRunId(dispatchId),
          "Canceled by execution placement.",
        );
        if (result?.canceled !== true) {
          throw new Error(
            "The exact local-chat cancellation was not acknowledged.",
          );
        }
      },
      event: (name, data) => getFileLogger()?.process(name, data),
      log: (level, message, error) => {
        const logger = level === "error" ? console.error : console.warn;
        if (error === undefined) {
          logger(`[execution-placement] ${message}`);
        } else {
          logger(`[execution-placement] ${message}`, error);
        }
      },
    });
    this.placementOwnerScope = ownerScope;
    this.hostExecutionPlacementBridge = bridge;
    try {
      await bridge.start();
      this.hostExecutionPlacementRetryAttempt = 0;
      void this.requestWorker(METHOD_NAMES.INTERNAL_WORKER_PLACEMENT_RECONCILED, undefined, {
        ensureWorker: true,
        recordActivity: false,
        retryOnceOnDisconnect: false,
      }).catch(() => undefined);
    } catch (error) {
      if (this.hostExecutionPlacementBridge === bridge) {
        this.hostExecutionPlacementBridge = null;
      }
      try {
        await bridge.stop();
      } catch (stopError) {
        this.hostExecutionPlacementBridge = bridge;
        this.scheduleHostExecutionPlacementRetry();
        throw new Error(
          "Execution placement startup cleanup did not reach its cancellation/drain barrier.",
          { cause: stopError },
        );
      }
      console.warn(
        "[execution-placement] Desktop placement bridge did not start; retrying.",
        error,
      );
      this.scheduleHostExecutionPlacementRetry();
    }
  }
  syncHostAccountServices() {
    const authToken = this.getConfiguredHostAuthToken();
    const backendUrl = this.getConfiguredHostBackendUrl();
    const signedIn =
      this.started &&
      this.hostReady &&
      Boolean(authToken && backendUrl) &&
      Boolean(this.configCache.hasConnectedAccount);
    const key = signedIn ? `${backendUrl}\n${authToken}` : null;
    if (signedIn && this.hostExecutionPlacementBridge?.isRegistered) {
      void this.claimDeviceIdentitySuccession();
    }
    this.tellSchedulerAccount();
    if (key === this.hostAccountServicesKey) return;
    this.hostAccountServicesKey = key;
    this.resubscribeCloudSchedules();
  }
  on(eventName: string, listener: (...args: any[]) => void) {
    this.events.on(eventName, listener);
    return () => {
      this.events.removeListener(eventName, listener);
    };
  }
  onAny(listener: (eventName: string, payload: unknown) => void) {
    this.events.anyListeners.add(listener);
    return () => {
      this.events.anyListeners.delete(listener);
    };
  }
  async start() {
    if (this.started) return;
    this.started = true;
    await fs
      .mkdir(this.options.initializeParams.stellaDataDirPath, {
        recursive: true,
        mode: 0o700,
      })
      .catch(() => undefined);
    await Promise.all([
      import("./app-services/customizations.js")
        .then(({ seedStellaDataDir }) =>
          seedStellaDataDir(
            this.options.initializeParams.stellaAppDir,
            this.options.initializeParams.stellaDataDirPath,
          ),
        )
        .catch((error) => {
          console.error(
            "[runtime-host] seeding the Stella home folder failed:",
            error instanceof Error ? error.message : String(error),
          );
        }),
      this.initializeHostServices(),
    ]);
    if (this.options.activation) {
      void this.options.activation.then(() => {
        if (!this.started) return;
        this.syncHostAccountServices();
        if (!this.options.disableLocalScheduler) this.scheduleLocalSchedulerStart(this.schedulerGeneration, LOCAL_SCHEDULER_DEFER_MS);
        return this.syncHostExecutionPlacement();
      }).catch((error) => console.warn("[runtime-host] Placement failed to resume after update:", error));
      return;
    }
    this.syncHostAccountServices();
    // Never awaited: it asks the app about this computer's sign-ins, and the app may need this runtime to answer (which
    // Claude Code to run). The app is attached only once this returns, so waiting here for it would never end.
    void this.syncHostExecutionPlacement().catch((error) => {
      console.warn(
        "[runtime-host] Execution placement failed to start:",
        error instanceof Error ? error.message : String(error),
      );
    });
    this.events.emit("runtime-connected", undefined);
    this.events.emit("runtime-ready", await this.buildHealthSnapshot(null));
  }
  suspendScheduling() {
    this.schedulerService?.stop();
  }
  sleepState(updating = false): { blockers: string[]; ticket: RuntimeSleepTicket } {
    const blockers: string[] = [];
    if (!this.started || !this.hostReady) blockers.push("host-starting");
    if (this.hasPendingWorkerRestartIntent()) blockers.push("pending-restart");
    if (!updating && this.placedDispatchByRunId.size > 0) blockers.push("placed-dispatch");
    if (this.pendingDestinationHandoffs.size > 0) blockers.push("destination-handoff");
    if (this.schedulerInitPromise || this.schedulerStartTimer) blockers.push("scheduler-starting");
    if (this.hostAuthTokenForcePromise || this.deviceSuccessionClaimPromise) blockers.push("account");
    if (this.hostExecutionPlacementSyncing > 0 || this.hostExecutionPlacementRetryTimer) {
      blockers.push("placement-sync");
    }
    let wakeAt: number | null = null;
    let zoneSensitive = false;
    const scheduler = this.schedulerService?.sleepState();
    if (scheduler) {
      if (scheduler.busy) blockers.push("scheduler-running");
      if (!updating && scheduler.liveEventSources > 0) blockers.push("event-sources");
      wakeAt = scheduler.wakeAt;
      zoneSensitive = scheduler.zoneSensitive;
    }
    let resume: RuntimeSleepResume | undefined;
    const bridge = this.hostExecutionPlacementBridge;
    if (bridge) {
      const placement = bridge.sleepState(updating);
      if (!placement.quiescent) {
        blockers.push(`placement:${placement.reason}`);
      } else {
        if (placement.wakeAt !== null) {
          wakeAt = wakeAt === null ? placement.wakeAt : Math.min(wakeAt, placement.wakeAt);
        }
        resume = { placement: placement.resume };
      }
    }
    return {
      blockers,
      ticket: {
        wakeAt,
        ...(zoneSensitive ? { zoneSensitive: true } : {}),
        ...(resume ? { resume } : {}),
      },
    };
  }
  presenceSocketEvents(events: unknown) {
    if (!Array.isArray(events)) return { ok: false };
    this.heldPresenceSockets?.receive(events as HeldSocketEvent[]);
    return { ok: true };
  }
  noteClientsChanged(clients: { count: number; held: readonly string[] | null; holdsPresence?: boolean }) {
    this.heldPresenceSockets?.noteClientsChanged(clients);
    if (clients.count > 0 && this.options.workerMode === "inproc") republishLentAi();
  }
  async stop(options?: { killWorker?: boolean; restarting?: boolean; sleeping?: boolean }) {
    this.started = false;
    this.hostReady = false;
    this.workerHealthCache = null;
    this.workerGeneration = 0;
    this.transitionWorker({ type: "host_stopped" });
    this.stopStaleWorkerQuiescencePoll();
    await this.workerController.stop(
      options?.killWorker ? "restart" : "stopped",
    );
    await this.stopHostServices(
      options?.sleeping
        ? { sleeping: true }
        : options?.restarting
          ? { restarting: true }
          : undefined,
    );
    if (!options?.sleeping) this.heldPresenceSockets?.closeAll("runtime_stopped");
    this.deviceIdentity = null;
    this.configCache = {};
    this.events.emit("runtime-disconnected", { reason: "stopped" });
  }
  async configure(params: RuntimeConfigureParams) {
    const applying = this.configureNow(params);
    // Settles once this account change has reached the runtime worker too (see driveKeepState).
    this.configuring = Promise.allSettled([this.configuring, applying]);
    return await applying;
  }
  private configuring: Promise<unknown> = Promise.resolve();
  private async configureNow(params: RuntimeConfigureParams) {
    const before = this.configCache;
    this.configCache = { ...this.configCache, ...params };
    if (params.enteredValuesForgottenAt) forgetEnteredValuesBefore(params.enteredValuesForgottenAt);
    const after = this.configCache;
    const signedInBefore = Boolean(before.authToken?.trim());
    const signedInAfter = Boolean(after.authToken?.trim());
    if (
      before.hasConnectedAccount !== after.hasConnectedAccount ||
      signedInBefore !== signedInAfter ||
      before.backendUrl !== after.backendUrl ||
      before.cloudSyncEnabled !== after.cloudSyncEnabled
    ) {
      getFileLogger()?.process("host.account-config", {
        hasConnectedAccount: after.hasConnectedAccount ?? null,
        token: signedInAfter,
        tokenChanged: before.authToken !== after.authToken,
        backendUrl: after.backendUrl ? "set" : null,
        cloudSync: after.cloudSyncEnabled ?? null,
      });
    }
    this.syncHostAccountServices();
    // The worker hears first: placement waits on the network, and a message sent meanwhile needs the account.
    const told = this.workerController.getConnection();
    const telling = told?.peer ? told.peer.request(METHOD_NAMES.INTERNAL_WORKER_CONFIGURE, params) : null;
    telling?.catch(() => undefined);
    await this.syncHostExecutionPlacement();
    const connection = this.workerController.getConnection();
    if (!connection?.peer) {
      return { ok: true };
    }
    if (telling && connection === told) return await telling;
    return await connection.peer.request(
      METHOD_NAMES.INTERNAL_WORKER_CONFIGURE,
      params,
    );
  }
  async health() {
    return await this.buildHealthSnapshot();
  }
  async restartWorker(
    reason = "runtime-reload",
    options: { now?: boolean } = {},
  ): Promise<{ ok: boolean }> {
    const startedAt = Date.now();
    const inproc = this.workerMode === "inproc";
    const stopped = await this.workerController.stop("restart", {
      retire: inproc,
      deferWhileAdmitting: true,
      stillIdle: () => this.readyToReplaceWorker(options.now === true),
    });
    if (!stopped) return { ok: false };
    this.events.emit("runtime-reloading", { reason: "worker-restart" });
    if (inproc) {
      getFileLogger()?.process("host.runtime-restart", { reason });
      this.options.inprocWorker!.restartProcess(reason);
      return { ok: true };
    }
    const stoppedAt = Date.now();
    await this.workerController.ensureStarted();
    const readyAt = Date.now();
    getFileLogger()?.process("host.worker-restart-latency", {
      stopMs: stoppedAt - startedAt,
      startMs: readyAt - stoppedAt,
      totalMs: readyAt - startedAt,
      generation: this.workerGeneration,
    });
    return { ok: true };
  }
  async ensureWorkerStarted() {
    await this.workerController.ensureStarted();
    return { ok: true };
  }
  async readPlacedAttachment(attachment: {
    url?: unknown;
    name?: unknown;
    mimeType?: unknown;
  }) {
    const source =
      typeof attachment?.url === "string" ? attachment.url.trim() : "";
    if (!source) throw new Error("A remote attachment is missing its source.");
    let bytes: Buffer;
    let inferredName =
      typeof attachment.name === "string" ? attachment.name.trim() : "";
    let contentType =
      typeof attachment.mimeType === "string" && attachment.mimeType.trim()
        ? attachment.mimeType.trim()
        : "application/octet-stream";
    const dataMatch = source.match(/^data:([^;,]+)?(?:;base64)?,(.*)$/s);
    if (dataMatch) {
      const encoded = dataMatch[2] ?? "";
      bytes = source.slice(0, source.indexOf(",")).includes(";base64")
        ? Buffer.from(encoded, "base64")
        : Buffer.from(decodeURIComponent(encoded), "utf8");
      if (dataMatch[1]) contentType = dataMatch[1];
    } else {
      const filePath = source.startsWith("file:")
        ? fileURLToPath(source)
        : source;
      bytes = await fs.readFile(filePath);
      inferredName ||= path.basename(filePath);
    }
    if (
      bytes.byteLength <= 0 ||
      bytes.byteLength > PLACED_ATTACHMENT_MAX_BYTES
    ) {
      throw new Error("Remote attachments must be between 1 byte and 20 MB.");
    }
    return {
      bytes,
      contentType,
      name: inferredName || "attachment",
    };
  }
  async uploadPlacedAttachments(
    payload: PlacedChatPayload,
    idempotencyKey: string,
  ) {
    const attachments = Array.isArray(payload.attachments) ? payload.attachments : [];
    if (attachments.length === 0) return [];
    if (attachments.length > TURN_ATTACHMENTS_MAX) {
      throw new Error(`You can attach up to ${TURN_ATTACHMENTS_MAX} files to one message.`);
    }
    const drive = this.ensureHostBackendClient();
    if (!drive) {
      throw new Error("Cross-device execution is not ready on this computer.");
    }
    const [{ uploadDriveFile }, { putSignedUpload }] = await Promise.all([
      import("@stella/contracts/backend/drive-upload"),
      import("@stella/contracts/request-deadline"),
    ]);
    const scope = createHash("sha256")
      .update(idempotencyKey)
      .digest("hex")
      .slice(0, 24);
    const uploaded = new Array<string>(attachments.length);
    let next = 0;
    const upload = async (index: number) => {
      const attachment = await this.readPlacedAttachment(attachments[index]!);
      const contentType = attachmentContentType({
        declared: attachment.contentType,
        bytes: attachment.bytes.subarray(0, 16),
      });
      const hasExtension = /\.[a-z0-9]{1,10}$/i.test(attachment.name);
      const extension = !hasExtension && (contentType?.startsWith("image/") || attachment.name === "attachment") ? extensionForContentType(contentType) : "";
      // The file keeps its own name: the AI and the chat show it from the path. The numbered folder keeps two alike apart.
      const drivePath = `execution-attachments/${scope}/${String(index + 1).padStart(2, "0")}/${portableFileName(`${attachment.name}${extension}`)}`;
      const record = await uploadDriveFile(
        drive,
        {
          path: drivePath,
          sizeBytes: attachment.bytes.byteLength,
          contentType: attachment.contentType,
          sendWithoutSavingIfFull: true,
          source: "execution-placement",
        },
        async (prepared) => {
          const response = await putSignedUpload({
            url: prepared.uploadUrl,
            contentType: prepared.contentType,
            body: attachment.bytes,
            label: "Uploading an attachment for your other device",
          });
          if (!response.ok) {
            throw new Error(
              `Remote attachment upload failed (${response.status}).`,
            );
          }
        },
        "replace",
      );
      uploaded[index] = record.path;
    };
    const worker = async () => {
      while (next < attachments.length) await upload(next++);
    };
    await Promise.all(Array.from({ length: Math.min(PLACED_UPLOADS_AT_ONCE, attachments.length) }, worker));
    return uploaded;
  }
  async startPlacedChat(
    payload: PlacedChatPayload,
    target: PlacedChatTarget,
    onUntaken?: (status: DispatchSummary) => void,
  ) {
    const submitting = this.placements.submitting(payload.conversationId);
    try {
      return await this.submitPlacedChat(payload, target, submitting, onUntaken);
    } catch (error) {
      throw submitting.stopped ? new StoppedWhilePlacedError() : error;
    } finally {
      this.placements.submitted(submitting);
    }
  }
  private stellaOnOwnPlan(signedIn: { claudeCode: boolean; chatGpt: boolean; antigravity: boolean }): boolean {
    const dataDir = this.options.initializeParams.stellaDataDirPath;
    const pick =
      getAgentRuntimeEngine(dataDir) === "claude_code_local" ? "claude-code" : (getModelOverride(dataDir, "orchestrator") ?? "");
    const engine = deviceEngineOfModel(pick);
    return engine === "claude-code"
      ? signedIn.claudeCode
      : engine === "chatgpt"
        ? signedIn.chatGpt
        : engine === "antigravity" && signedIn.antigravity;
  }

  /** This computer's load and free disk in the coarse bands it reports (contracts/machine-load.ts). */
  private readMachine(): MachineLoad | undefined {
    if (process.platform === "win32") return undefined;
    try {
      const fsStat = statfsSync(this.options.initializeParams.stellaDataDirPath || homedir());
      return {
        load: Math.round(loadavg()[0] ?? 0),
        cores: availableParallelism(),
        diskFreeGb: Math.round((fsStat.bavail * fsStat.bsize) / 1e9),
      };
    } catch {
      return undefined;
    }
  }

  private machineNow(): MachineLoad | undefined {
    const next = this.readMachine();
    if (next && machineLoadChanged(this.machineSent, next)) this.machineSent = next;
    if (!this.machineWatch) {
      // Rechecked each minute; presence is resent only when load or disk moves to another band.
      this.machineWatch = forkInterval(60_000, () => {
        const reading = this.readMachine();
        if (!reading || !machineLoadChanged(this.machineSent, reading)) return;
        this.hostExecutionPlacementBridge?.availabilityChanged();
      });
    }
    return this.machineSent;
  }

  private async chatGptSignedIn(): Promise<boolean> {
    return await this.oauthSignedIn("chatgpt");
  }

  private async antigravityHere(): Promise<{ models: string[]; tier?: string } | null> {
    const { antigravityHomeFor, knownAntigravityModels, knownAntigravitySignIn, knownAntigravityTier, revalidateAntigravityTier } =
      await import("../kernel/integrations/antigravity-cli-status.js");
    const home = antigravityHomeFor(this.options.initializeParams.stellaDataDirPath);
    if (!knownAntigravitySignIn(home)) return null;
    const { antigravityCliExecutable } = await import("../kernel/integrations/antigravity-cli-install.js");
    revalidateAntigravityTier(home, antigravityCliExecutable);
    const tier = knownAntigravityTier(home);
    return { models: knownAntigravityModels(home), ...(tier ? { tier } : {}) };
  }

  /** The account's Always-on choice, held live from the backend so a change reaches this computer's capabilities at once. */
  private accountAlwaysOnChoice(): AlwaysOnChoice | null {
    const client = this.ensureHostBackendClient();
    if (!client) return null;
    if (this.alwaysOnChoice?.client === client) return this.alwaysOnChoice.choice;
    this.alwaysOnChoice?.stop();
    const held: NonNullable<typeof this.alwaysOnChoice> = { client, choice: null, stop: () => {} };
    this.alwaysOnChoice = held;
    held.stop = client.watch(
      "preferences.get",
      {},
      (value) => {
        const choice = value.alwaysOn ?? null;
        if (choice === held.choice) return;
        held.choice = choice;
        this.hostExecutionPlacementBridge?.availabilityChanged();
      },
      () => {
        if (held.choice === null) return;
        held.choice = null;
        this.hostExecutionPlacementBridge?.availabilityChanged();
      },
    );
    return held.choice;
  }

  private async oauthSignedIn(provider: string): Promise<boolean> {
    const known = this.planLogins;
    if (steadyNow() - known.at >= 60_000 && !known.pending) {
      known.pending = (async () => {
        const answer = (await this.options.hostHandlers
          .requestLlmCredentials?.({ operation: "list" })
          .catch(() => undefined)) as { ok?: boolean; oauthProviders?: unknown; chatGptPlanType?: unknown } | undefined;
        const last = this.planLogins;
        // A check that didn't answer (a busy computer, a worker restarting) changes nothing, and a sign-in this
        // computer had is gone only when two checks in a row miss it: one bad check used to take the plan off
        // the device list and turn work away from it.
        if (answer?.ok !== true || !Array.isArray(answer.oauthProviders)) {
          this.planLogins = { ...last, pending: undefined, at: last.at === 0 ? steadyNow() : steadyNow() - 45_000 };
          return;
        }
        const now = answer.oauthProviders.filter((entry): entry is string => typeof entry === "string");
        const missing = last.at === 0 ? [] : last.providers.filter((provider) => !now.includes(provider));
        const gone = missing.filter((provider) => last.outStrike?.includes(provider));
        const kept = missing.filter((provider) => !gone.includes(provider));
        this.planLogins = {
          providers: [...now, ...kept],
          ...(typeof answer.chatGptPlanType === "string"
            ? { chatGptPlanType: answer.chatGptPlanType }
            : kept.length > 0 && last.chatGptPlanType
              ? { chatGptPlanType: last.chatGptPlanType }
              : {}),
          ...(kept.length > 0 ? { outStrike: kept } : {}),
          at: kept.length > 0 ? steadyNow() - 45_000 : steadyNow(),
        };
      })();
      if (known.at === 0) await known.pending;
    }
    return this.planLogins.providers.includes(provider);
  }

  private async claudeCodeSignedIn(): Promise<boolean> {
    const known = this.claudeCodeLogin;
    if (steadyNow() - known.at >= 60_000 && !known.pending) {
      known.pending = (async () => {
        const answer = (await this.options.hostHandlers
          .requestLlmCredentials?.({ operation: "claude-config", cached: true })
          .catch(() => undefined)) as ({ ok?: boolean; signedIn?: boolean } & ClaudeLoginPlan) | undefined;
        const last = this.claudeCodeLogin;
        // As with the plan sign-ins: no answer changes nothing, and "signed out" after a sign-in needs a second
        // check (15 s later) saying so too.
        if (answer?.ok !== true) {
          this.claudeCodeLogin = { ...last, pending: undefined, at: last.at === 0 ? steadyNow() : steadyNow() - 45_000 };
          return;
        }
        const signedIn = answer.signedIn === true;
        if (!signedIn && last.signedIn && !last.outStrike) {
          this.claudeCodeLogin = { ...last, pending: undefined, outStrike: true, at: steadyNow() - 45_000 };
          return;
        }
        this.claudeCodeLogin = {
          fableUsesCredits: claudeFableUsesCredits(answer),
          plan: { plan: answer.plan ?? null, seatTier: answer.seatTier ?? null },
          signedIn,
          at: steadyNow(),
        };
      })();
      if (known.at === 0) await known.pending;
    }
    return this.claudeCodeLogin.signedIn;
  }

  private async submitPlacedChat(
    payload: PlacedChatPayload,
    target: PlacedChatTarget,
    submitting: SubmittingPlacement,
    onUntaken?: (status: DispatchSummary) => void,
  ) {
    const enteredAt = Date.now();
    const preparationAt = performance.now();
    await this.syncHostExecutionPlacement();
    const placementReadyMs = Math.round(performance.now() - preparationAt);
    const bridge = this.hostExecutionPlacementBridge;
    if (!bridge?.isRunning) {
      throw new Error("Cross-device execution is not ready on this computer.");
    }
    const idempotencyKey = (
      payload.idempotencyKey?.trim() ||
      payload.userMessageEventId?.trim() ||
      payload.requestId?.trim() ||
      `desktop:${crypto.randomUUID()}`
    ).slice(0, 128);
    const attachmentAt = performance.now();
    const attachments = await this.uploadPlacedAttachments(
      payload,
      idempotencyKey,
    );
    const attachmentsMs = Math.round(performance.now() - attachmentAt);
    const [
      { PlacedChatTooLargeError, placedChatContext },
      { canonicalDispatchPayloadJson },
    ] = await Promise.all([
      import("./placed-chat-context.js"),
      import("@stella/contracts/turn-plane/pairing-proof"),
    ]);
    const prompt =
      typeof payload.userPrompt === "string" ? payload.userPrompt.trim() : "";
    const context = payload.handoff === true ? undefined : placedChatContext(payload);
    if (!prompt && !context?.text && attachments.length === 0) {
      throw new Error("A prompt is required.");
    }
    const dispatchPayload: DispatchPayload = {
      schemaVersion: 1,
      prompt,
      conversationId: payload.conversationId,
      clientMsgId: idempotencyKey,
      userMessageEventId: payload.userMessageEventId ?? idempotencyKey,
      ...(payload.locale ? { locale: payload.locale } : {}),
      ...(attachments.length ? { attachments } : {}),
      ...(context ? { context } : {}),
      ...(payload.handoff === true ? { handoff: true } : {}),
      ...(payload.handoff === true && payload.handoffModel ? { model: payload.handoffModel } : {}),
      ...(hiddenSend(payload) ? { hidden: true } : {}),
    };
    const payloadBytes = Buffer.byteLength(canonicalDispatchPayloadJson(dispatchPayload), "utf8");
    if (payloadBytes > DISPATCH_PAYLOAD_MAX_BYTES) {
      throw new PlacedChatTooLargeError(
        `This message is too large to send (${Math.ceil(payloadBytes / 1024).toLocaleString("en-US")} KB; the limit is ${(DISPATCH_PAYLOAD_MAX_BYTES / 1024).toLocaleString("en-US")} KB). Attach the long text as a file instead.`,
      );
    }
    getFileLogger()?.process("chat.dispatch-prepared", {
      requestId: payload.requestId,
      originUserMessageId: payload.userMessageEventId,
      enteredAt,
      dispatchAt: Date.now(),
      placementReadyMs,
      attachmentsMs,
      preparationMs: Math.round(performance.now() - preparationAt),
      payloadBytes,
    });
    const submit = (request: DispatchPayload) => bridge.submitDesktopExecution({
      idempotencyKey,
      requestedTargetMode: target.mode,
      ...(target.mode === "device"
        ? { requestedExecutorDeviceId: target.deviceId }
        : {}),
      payload: request,
      kind: "chat",
      subject: "portable",
      conversationId: payload.conversationId,
      ...(payload.workAccount ? { workAccount: payload.workAccount } : {}),
      requiredCapabilities: [
        "chat",
        ...(attachments.length ? ["attachments" as const] : []),
      ],
    });
    const dispatch = await submit(dispatchPayload).catch((error: unknown) => {
      const limit = refusedAttachmentLimit(error);
      if (limit === null || attachments.length <= limit) throw error;
      return submit({ ...dispatchPayload, ...withinAttachmentLimit({ prompt, attachments, context }, limit) });
    });
    if (!dispatch?.dispatchId)
      throw new Error("Execution placement returned an invalid dispatch.");
    this.placements.submitted(submitting, dispatch.dispatchId);
    if (submitting.stopped) void this.stopPlacedDispatches([dispatch.dispatchId]);
    void this.forgetEndedPlacements(payload.conversationId, dispatch.dispatchId);
    const runId = `placed:${dispatch.dispatchId}`;
    const requestId = payload.requestId;
    const userMessageId =
      target.mode === "cloud"
        ? dispatch.dispatchId
        : (payload.userMessageEventId ?? idempotencyKey);
    let terminal = false;
    const placed: PlacedDispatch = {
      dispatchId: dispatch.dispatchId,
      runId,
      requestId,
      conversationId: payload.conversationId,
      userMessageId,
      subscription: null,
    };
    this.placedDispatchByRunId.set(runId, placed);
    const finish = () => {
      if (terminal) return;
      terminal = true;
      placed.subscription?.unsubscribe();
      this.placedDispatchByRunId.delete(runId);
    };
    const onStatus = (status: DispatchSummary | null | undefined) => {
      if (!status || status.dispatchId !== dispatch.dispatchId || terminal)
        return;
      if (isDispatchEnded(status)) {
        this.placements.ended(status.dispatchId);
        finish();
        if (status.state === "failed" || status.state === "blocked" || status.state === "canceled") {
          onUntaken?.(status);
        }
        return;
      }
      if (status.state === "reconciliation_required") {
        finish();
        onUntaken?.(status);
        return;
      }
      if (isCloudHandedOff(status)) finish();
    };
    placed.subscription = bridge.watchDispatch(dispatch.dispatchId, onStatus, dispatch);
    onStatus(dispatch);
    return { runId, userMessageId };
  }
  async healthCheck() {
    const health = await this.getWorkerHealth({ ensureWorker: false });
    return health?.health ?? null;
  }
  async listModels(request: unknown = {}) {
    return await this.requestWorker(
      METHOD_NAMES.INTERNAL_WORKER_LIST_MODELS,
      request,
      { ensureWorker: true, recordActivity: false },
    );
  }
  async switchExecutionDestination(
    params:
      | {
          conversationId?: unknown;
          target?: { mode?: unknown; deviceId?: unknown } | null;
          prompt?: unknown;
          model?: unknown;
          brain?: unknown;
          workAccount?: unknown;
        }
      | null
      | undefined,
  ) {
    const conversationId =
      typeof params?.conversationId === "string"
        ? params.conversationId.trim()
        : "";
    const requested =
      params?.target && typeof params.target === "object"
        ? params.target
        : null;
    if (!conversationId || !requested) {
      return {
        ok: false,
        error: "A conversation and a destination are required.",
      };
    }
    const deviceId =
      typeof requested.deviceId === "string" ? requested.deviceId.trim() : "";
    const target: PlacedChatTarget | { mode: "automatic" } =
      requested.mode === "cloud"
        ? { mode: "cloud" }
        : requested.mode === "device" &&
            deviceId &&
            deviceId !== this.deviceIdentity?.deviceId
          ? { mode: "device", deviceId }
          : { mode: "automatic" };
    const prompt =
      typeof params?.prompt === "string" ? params.prompt.trim() : "";
    if (target.mode !== "automatic") {
      if (!prompt) {
        return {
          ok: false,
          error: "A brief is required to continue at the destination.",
        };
      }
      await this.syncHostExecutionPlacement();
      if (!this.hostExecutionPlacementBridge?.isRunning) {
        return {
          ok: false,
          error:
            "Cross-device execution is not ready on this computer yet. Try again in a moment, or spawn an agent with that destination instead.",
        };
      }
    }
    if (params?.brain !== true) {
      try {
        await this.options.hostHandlers.setExecutionTarget?.({ target });
      } catch (error) {
        console.warn(
          "[execution-destination] the app's destination picker could not be updated.",
          error,
        );
      }
    }
    if (target.mode === "automatic") return { ok: true };
    const handoffId = crypto.randomUUID();
    const handoffModel =
      params?.brain === true && typeof params.model === "string"
        ? params.model.trim().slice(0, 200)
        : "";
    const placedPayload: PlacedChatPayload = {
      conversationId,
      userPrompt: piBrainHandoffPrompt(
        hostname().trim() || "another computer",
        prompt,
      ),
      requestId: `handoff:${handoffId}`,
      userMessageEventId: `handoff-${handoffId}`,
      storageMode: "cloud",
      handoff: true,
      ...(handoffModel ? { handoffModel } : {}),
      ...(typeof params?.workAccount === "string" ? { workAccount: params.workAccount } : {}),
    };
    const previous = this.pendingDestinationHandoffs.get(conversationId);
    if (previous) previous.canceled = true;
    const pending = { canceled: false };
    this.pendingDestinationHandoffs.set(conversationId, pending);
    void (async () => {
      await hostRuntime.runPromise(Effect.sleep(DESTINATION_HANDOFF_DELAY_MS));
      if (pending.canceled) return;
      if (this.pendingDestinationHandoffs.get(conversationId) === pending) {
        this.pendingDestinationHandoffs.delete(conversationId);
      }
      await this.startPlacedChat(placedPayload, target);
    })().catch((error) => {
      console.warn(
        "[execution-destination] the hand-off to the new destination failed.",
        error,
      );
    });
    return { ok: true };
  }
  async placePiBrainNote(
    params:
      | {
          conversationId?: unknown;
          target?: { mode?: unknown; deviceId?: unknown } | null;
          prompt?: unknown;
          id?: unknown;
          workAccount?: unknown;
        }
      | null
      | undefined,
  ) {
    const conversationId =
      typeof params?.conversationId === "string"
        ? params.conversationId.trim()
        : "";
    const requested =
      params?.target && typeof params.target === "object"
        ? params.target
        : null;
    const deviceId =
      typeof requested?.deviceId === "string" ? requested.deviceId.trim() : "";
    const target: PlacedChatTarget | null =
      requested?.mode === "cloud"
        ? { mode: "cloud" }
        : requested?.mode === "device" &&
            deviceId &&
            deviceId !== this.deviceIdentity?.deviceId
          ? { mode: "device", deviceId }
          : null;
    const prompt =
      typeof params?.prompt === "string" ? params.prompt.trim() : "";
    const id = typeof params?.id === "string" ? params.id.trim() : "";
    if (!conversationId || !target || !prompt || !id) {
      return {
        ok: false,
        error: "A conversation, another host, a note and its id are required.",
      };
    }
    try {
      await this.startPlacedChat(
        {
          conversationId,
          userPrompt: prompt,
          requestId: id,
          userMessageEventId: id,
          storageMode: "cloud",
          handoff: true,
          ...(typeof params?.workAccount === "string" ? { workAccount: params.workAccount } : {}),
        },
        target,
      );
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        ...(placementUnavailable(error) ? { unavailable: true } : {}),
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
  async brainTarget(
    conversationId: string,
    storageMode: unknown,
  ): Promise<PlacedChatTarget | null> {
    if (storageMode === "local" || conversationId.startsWith("local_")) {
      return null;
    }
    const brain = await this.requestWorker<PiChatBrainResult>(
      METHOD_NAMES.INTERNAL_WORKER_PI_CHAT,
      { op: "brain", conversationId },
      {
        ensureWorker: true,
        recordActivity: false,
      },
    ).catch(() => null);
    return brain && brain.here === false && brain.target ? brain.target : null;
  }
  private async answerUntakenSend(
    request: Extract<PiChatRequest, { op: "submit" }>,
    send: PiChatSend,
    target: PlacedChatTarget,
    status: DispatchSummary,
  ): Promise<void> {
    this.untakenAnswers.add(request.requestId);
    try {
      await this.answerUntakenSendOnce(request, send, target, status);
    } finally {
      this.untakenAnswers.delete(request.requestId);
    }
  }
  private async piSendStatus(request: Extract<PiChatRequest, { op: "sendStatus" }>): Promise<PiChatSendStatus> {
    const ensureWorker = request.wake !== false;
    const ask = async () =>
      ((await this.requestWorker(
        METHOD_NAMES.INTERNAL_WORKER_PI_CHAT,
        { op: "sendStatus", conversationId: request.conversationId, requestId: request.requestId },
        { ensureWorker, recordActivity: false },
      ).catch(() => undefined)) as PiChatSendStatus | undefined) ?? { status: "unknown" };
    const here = await ask();
    if (here.status !== "unknown" || !request.dispatchId) return here;
    const unknown: PiChatSendStatus = { status: "unknown", ...(here.settled === true ? { settled: true } : {}) };
    const answering = () =>
      this.untakenAnswers.has(request.requestId) ||
      [...this.placedDispatchByRunId.values()].some((placed) => placed.requestId === request.requestId);
    if (answering()) return { status: "pending" };
    const keys = await Promise.all(
      [movedSendKey(request.requestId), request.dispatchId].map((key) =>
        this.piSendJournaled(request.conversationId, key, ensureWorker),
      ),
    );
    if (keys.includes(true)) return { status: "journaled" };
    const moved = keys.every((journaled) => journaled === false) ? false : undefined;
    const status = await this.hostExecutionPlacementBridge?.getDispatchStatus(request.dispatchId).catch(() => undefined);
    if (!status) return unknown;
    if (status.state === "completed") return { status: "journaled" };
    if (!isDispatchEnded(status)) return status.state === "reconciliation_required" ? unknown : { status: "pending" };
    if (answering()) return { status: "pending" };
    if (here.settled !== true || moved !== false) return unknown;
    await this.requestWorker(
      METHOD_NAMES.INTERNAL_WORKER_PI_CHAT,
      {
        op: "sendFailed",
        conversationId: request.conversationId,
        requestId: request.requestId,
        message: status.state === "canceled" ? STOPPED_BEFORE_READ : `Your message wasn't delivered: ${untakenReason(status)}`,
      },
      { ensureWorker: true, recordActivity: false },
    ).catch(() => undefined);
    return await ask();
  }
  private async piSendFence(request: Extract<PiChatRequest, { op: "sendFence" }>): Promise<PiChatSendStatus> {
    const status = () => this.piSendStatus({ ...request, op: "sendStatus" });
    const fence = async () =>
      ((await this.requestWorker(
        METHOD_NAMES.INTERNAL_WORKER_PI_CHAT,
        { op: "sendFence", conversationId: request.conversationId, requestId: request.requestId },
        { ensureWorker: true, recordActivity: false },
      ).catch(() => undefined)) as PiChatSendStatus | undefined) ?? { status: "unknown" };
    const known = await status();
    if (known.status !== "unknown") return known;
    if (!request.dispatchId) return await fence();
    const dispatchId = request.dispatchId;
    const ended = await this.hostExecutionPlacementBridge
      ?.cancelDispatch({ dispatchId, cancelRequestId: `cancel:${dispatchId}`, reason: "Canceled by the user." })
      .catch(() => undefined);
    if (!ended || !isDispatchEnded(ended)) return known;
    this.placements.ended(dispatchId);
    if (ended.state === "completed") return { status: "journaled" };
    const after = await status();
    return after.status === "unknown" ? await fence() : after;
  }
  private async answerUntakenSendOnce(
    request: Extract<PiChatRequest, { op: "submit" }>,
    send: PiChatSend,
    target: PlacedChatTarget,
    status: DispatchSummary,
  ): Promise<void> {
    const reason = untakenReason(status);
    getFileLogger()?.process("chat.placed-untaken", {
      requestId: request.requestId,
      dispatchId: status.dispatchId,
      state: status.state,
      errorCode: status.errorCode,
      target: target.mode,
    });
    const pi = async (body: PiChatRequest) =>
      await this.requestWorker(METHOD_NAMES.INTERNAL_WORKER_PI_CHAT, body, {
        ensureWorker: true,
        recordActivity: false,
      });
    const tell = async (message: string) => {
      await pi({
        op: "sendFailed",
        conversationId: request.conversationId,
        requestId: request.requestId,
        message,
      }).catch(() => undefined);
    };
    if (status.state === "canceled") {
      if ((await this.piSendJournaled(request.conversationId, request.requestId)) === false) await tell(STOPPED_BEFORE_READ);
      return;
    }
    if (status.state === "reconciliation_required") {
      await tell(
        "Your message reached the computer Stella runs on, but it went offline before answering. It answers once that computer is back; send it again to have it answered now.",
      );
      return;
    }
    try {
      if ((await this.piSendJournaled(request.conversationId, request.requestId)) === true) return;
      const here = await this.brainTarget(request.conversationId, send.storageMode);
      if (!here) {
        await this.requestWorker(
          METHOD_NAMES.INTERNAL_WORKER_PI_CHAT,
          { ...request, send: { ...send, followSender: true } },
          { ensureWorker: true, recordActivity: true, admitsTurn: true },
        );
        return;
      }
      if (here.mode === "device") {
        const tookOver = await this.requestWorker(
          METHOD_NAMES.INTERNAL_WORKER_PI_CHAT,
          { ...request, send: { ...send, followSender: true, failover: true } },
          { ensureWorker: true, recordActivity: true, admitsTurn: true },
        ).then(
          () => true,
          (error: unknown) => {
            console.warn("[pi-chat] This computer could not take over a send its holder did not take.", error);
            return false;
          },
        );
        if (tookOver) return;
      }
      const moved = await this.startPlacedChat(
        {
          conversationId: request.conversationId,
          userPrompt: request.text,
          requestId: request.requestId,
          userMessageEventId: request.requestId,
          idempotencyKey: movedSendKey(request.requestId),
          ...(send.messageMetadata ? { messageMetadata: send.messageMetadata } : {}),
          ...(typeof send.selectedText === "string" ? { selectedText: send.selectedText } : {}),
          ...(send.chatContext && typeof send.chatContext === "object"
            ? { chatContext: send.chatContext }
            : {}),
          ...(Array.isArray(send.attachments) && send.attachments.length
            ? { attachments: send.attachments as RuntimeAttachmentRef[] }
            : {}),
          ...(send.locale ? { locale: send.locale } : {}),
        },
        { mode: "cloud" },
        (ended) =>
          void (ended.state === "canceled"
            ? this.piSendJournaled(request.conversationId, request.requestId).then((journaled) => {
                if (journaled === false) return tell(STOPPED_BEFORE_READ);
              })
            : tell(
                `Your message wasn't delivered: ${reason} Stella's cloud couldn't answer it either (${ended.errorMessage?.trim() || ended.state}).`,
              )),
      );
      await pi({
        op: "sendMoved",
        conversationId: request.conversationId,
        requestId: request.requestId,
        userMessageId: moved.userMessageId,
      });
      void pi({ op: "follow", conversationId: request.conversationId }).catch(() => undefined);
    } catch (error) {
      console.warn("[pi-chat] A send where Stella runs did not take could not be answered elsewhere either.", error);
      await tell(
        `Your message wasn't delivered: ${reason} It couldn't be answered elsewhere either (${error instanceof Error ? error.message : String(error)}).`,
      );
    }
  }
  async sendAgentInput(payload: unknown) {
    return await this.requestWorker(
      METHOD_NAMES.INTERNAL_WORKER_SEND_AGENT_INPUT,
      payload,
      {
        ensureWorker: true,
        recordActivity: true,
      },
    );
  }
  async piChat(request: PiChatRequest | PiJournalRequest) {
    if (request?.op === "submit") {
      const asPasted = typedTextAsPasted(request.text, request.send?.chatContext?.pastedTexts);
      if (asPasted) {
        request = {
          ...request,
          text: asPasted.text,
          send: {
            ...request.send,
            chatContext: { ...(request.send?.chatContext ?? { window: null }), pastedTexts: asPasted.pastedTexts },
          },
        };
      }
    }
    const target =
      request?.op === "submit"
        ? await this.brainTarget(
            request.conversationId,
            request.send?.storageMode,
          )
        : null;
    if (target && request.op === "submit") {
      const submitted = request;
      const send: PiChatSend = request.send ?? {};
      try {
        const placed = await this.startPlacedChat(
          {
            conversationId: request.conversationId,
            userPrompt: request.text,
            requestId: request.requestId,
            userMessageEventId: request.requestId,
            ...(send.messageMetadata ? { messageMetadata: send.messageMetadata } : {}),
            ...(typeof send.selectedText === "string"
              ? { selectedText: send.selectedText }
              : {}),
            ...(send.chatContext && typeof send.chatContext === "object"
              ? { chatContext: send.chatContext }
              : {}),
            ...(Array.isArray(send.attachments) && send.attachments.length
              ? { attachments: send.attachments as RuntimeAttachmentRef[] }
              : {}),
            ...(send.locale ? { locale: send.locale } : {}),
          },
          target,
          (status) => void this.answerUntakenSend(submitted, send, target, status),
        );
        void this.requestWorker(
          METHOD_NAMES.INTERNAL_WORKER_PI_CHAT,
          { op: "follow", conversationId: request.conversationId },
          {
            ensureWorker: true,
            recordActivity: false,
          },
        ).catch(() => undefined);
        return {
          placed: { runId: placed.runId, userMessageId: placed.userMessageId },
        };
      } catch (error) {
        if (error instanceof StoppedWhilePlacedError || placementRefusedMessage(error) || (target.mode !== "device" && !placementUnavailable(error))) throw error;
        console.warn(
          "[pi-chat] Where Stella runs could not take this message; this computer answers it.",
          error,
        );
        request = { ...request, send: { ...send, followSender: true } };
      }
    }
    if (request?.op === "sendStatus") return await this.piSendStatus(request);
    if (request?.op === "sendFence") return await this.piSendFence(request);
    if (request?.op === "abort")
      await this.cancelPiPlacements(
        request.conversationId,
        request.dispatchIds,
      );
    const admitsTurn = request?.op === "submit" || request?.op === "journal.turn";
    const answer = await this.requestWorker(
      METHOD_NAMES.INTERNAL_WORKER_PI_CHAT,
      request,
      {
        ensureWorker: true,
        recordActivity: admitsTurn,
        admitsTurn,
      },
    );
    // Whoever writes in a chat that waited takes it on, and its schedules with it.
    if (admitsTurn && request.conversationId.startsWith("local_")) {
      this.tellSchedulerAccount();
      if (MORNING_BRIEF_FOR_EVERYONE && request.op === "submit" && this.scheduleAccount() === null && !this.options.disableLocalScheduler) {
        const id = request.conversationId;
        void this.ensureSchedulerAsync().then(scheduler => scheduler.noteMorningBriefInput(id)).catch(error => {
          console.warn("[runtime-host] Could not prepare the morning brief", error);
        });
      }
    }
    if (request?.op === "importLocal" && (answer as { answering?: boolean } | undefined)?.answering === false) this.followCopiedChats(request.fromConversationId);
    return answer;
  }
  async cancelPiPlacements(conversationId: string, remoteTurnIds: unknown) {
    const running = new Set(
      Array.isArray(remoteTurnIds)
        ? remoteTurnIds.filter((id): id is string => typeof id === "string" && id.length > 0)
        : [],
    );
    const ids = new Set([...running].filter((id) => /^(dsp|exec):/.test(id)));
    const placedHere = [...this.placedDispatchByRunId.values()].filter(
      (placed) => placed.conversationId === conversationId,
    );
    const placedAtStop = this.placements.stop(conversationId);
    const queuedBehindRun = new Set<string>();
    if (running.size > 0) {
      await Promise.all(
        placedHere.map(async (placed) => {
          if (
            running.has(placed.dispatchId) ||
            running.has(placed.userMessageId) ||
            (placed.requestId !== undefined && running.has(placed.requestId))
          ) {
            return;
          }
          if (placed.requestId && (await this.piSendJournaled(conversationId, placed.requestId)) === true) return;
          queuedBehindRun.add(placed.dispatchId);
        }),
      );
    }
    for (const id of placedAtStop) {
      if (!queuedBehindRun.has(id)) ids.add(id);
    }
    for (const placed of placedHere) {
      if (!queuedBehindRun.has(placed.dispatchId)) ids.add(placed.dispatchId);
    }
    await this.stopPlacedDispatches([...ids]);
  }
  private async piSendJournaled(
    conversationId: string,
    requestId: string | undefined,
    ensureWorker = true,
  ): Promise<boolean | undefined> {
    if (!requestId) return false;
    const known = (await this.requestWorker(
      METHOD_NAMES.INTERNAL_WORKER_PI_CHAT,
      { op: "journaled", conversationId, requestId },
      { ensureWorker, recordActivity: false },
    ).catch(() => undefined)) as { journaled?: boolean; settled?: boolean } | undefined;
    if (known?.journaled === true) return true;
    return known?.journaled === false && known.settled !== false ? false : undefined;
  }
  private async stopPlacedDispatches(dispatchIds: readonly string[]) {
    const bridge = this.hostExecutionPlacementBridge;
    if (!bridge) return;
    await Promise.all(
      dispatchIds.map((dispatchId) =>
        bridge
          .cancelDispatch({
            dispatchId,
            cancelRequestId: `cancel:${dispatchId}`,
            reason: "Canceled by the user.",
          })
          .then((status) => {
            if (isDispatchEnded(status)) this.placements.ended(dispatchId);
          })
          .catch((error: unknown) =>
            console.warn(`[placement] Could not stop ${dispatchId}.`, error),
          ),
      ),
    );
  }
  private async forgetEndedPlacements(conversationId: string, except: string) {
    const bridge = this.hostExecutionPlacementBridge;
    if (!bridge) return;
    for (const dispatchId of this.placements.placedIn(conversationId, except)) {
      const status = await bridge.getDispatchStatus(dispatchId).catch(() => undefined);
      if (status !== undefined && isDispatchEnded(status)) this.placements.ended(dispatchId);
    }
  }
  async runAutomationTurn(payload: unknown) {
    return await this.requestWorker<RuntimeAutomationTurnResult>(
      METHOD_NAMES.INTERNAL_WORKER_RUN_AUTOMATION,
      payload,
      {
        ensureWorker: true,
        recordActivity: true,
        rpc: AGENT_RUN_RPC_OPTIONS,
      },
    );
  }
  async runBlockingLocalAgent(payload: RuntimeLocalAgentRequest) {
    return await this.requestWorker<{
      status: string;
      finalText?: string;
      error?: string;
      threadId?: string;
      waitingFor?: string;
      moved?: true;
    }>(METHOD_NAMES.INTERNAL_WORKER_RUN_BLOCKING_AGENT, payload, {
      ensureWorker: true,
      recordActivity: true,
      retryOnceOnDisconnect: false,
      rpc: AGENT_RUN_RPC_OPTIONS,
    });
  }
  async cancelBlockingLocalAgent(
    agentId: string,
    reason: string,
    executionId?: string,
  ) {
    return await this.requestWorker<{ canceled?: boolean } | null>(
      METHOD_NAMES.INTERNAL_WORKER_CANCEL_BLOCKING_AGENT,
      { agentId, reason, ...(executionId ? { executionId } : {}) },
      {
        ensureWorker: true,
        recordActivity: true,
      },
    );
  }
  async cancelPlacementAutomation(runId: string, reason: string) {
    return await this.requestWorker<{ canceled?: boolean } | null>(
      METHOD_NAMES.INTERNAL_WORKER_CANCEL_PLACEMENT_AUTOMATION,
      { runId, reason },
      {
        ensureWorker: true,
        recordActivity: true,
        retryOnceOnDisconnect: false,
      },
    );
  }
  async messageAgent(payload: {
    threadId: string;
    messageId: string;
    text: string;
    model?: string;
    workAccount?: string;
  }): Promise<AgentMessageDeviceOutcome> {
    const result = await this.requestWorker<{
      outcome?: AgentMessageDeviceOutcome;
    } | null>(
      METHOD_NAMES.INTERNAL_WORKER_DELIVER_AGENT_MESSAGE,
      { ...payload, ownerGeneration: "" },
      { ensureWorker: true, recordActivity: true },
    );
    return result?.outcome ?? "refused";
  }
  async stopAgent(threadId: string): Promise<AgentStopDeviceOutcome> {
    const result = await this.requestWorker<{
      outcome?: AgentStopDeviceOutcome;
    } | null>(
      METHOD_NAMES.INTERNAL_WORKER_STOP_LOCAL_AGENT,
      { threadId, ownerGeneration: "" },
      { ensureWorker: true, recordActivity: true, retryOnceOnDisconnect: false },
    );
    return result?.outcome ?? "refused";
  }
  async eraseAgentThreads(threadPrefix: string): Promise<{ chats: number; threads: string[]; claudeSessions: number }> {
    return await this.requestWorker<{ chats: number; threads: string[]; claudeSessions: number }>(
      METHOD_NAMES.INTERNAL_WORKER_ERASE_AGENT_THREADS,
      { threadPrefix },
      { ensureWorker: true, recordActivity: true, retryOnceOnDisconnect: false },
    );
  }
  async takeOverClaudeSessions(login: { configDir: string; email: string }): Promise<void> {
    await this.requestWorker(METHOD_NAMES.INTERNAL_WORKER_TAKE_OVER_CLAUDE_SESSIONS, login, { ensureWorker: true, recordActivity: false });
  }
  /** Another account signed in: the one before puts its Drive folder away. False when it couldn't. */
  async leaveDrive(): Promise<boolean> {
    return await this.requestWorker<boolean>(METHOD_NAMES.INTERNAL_WORKER_LEAVE_DRIVE, {}, { ensureWorker: false, recordActivity: false, retryOnceOnDisconnect: false });
  }
  async forgottenChats(): Promise<{ left: string[]; unsent: Record<string, string>; attached: Record<string, number> }> {
    const answer = await this.requestWorker<{ left: string[]; unsent: Record<string, string>; attached: Record<string, number> }>(
      METHOD_NAMES.INTERNAL_WORKER_FORGOTTEN_CHATS,
      {},
      { ensureWorker: true, recordActivity: true },
    );
    if (!this.options.disableLocalScheduler) await this.ensureSchedulerAsync().then((scheduler) => this.forgetReminders(scheduler)).catch(() => undefined);
    return answer;
  }
  /** Of chats that were removed. Stopped before this, the scheduler's next start does it. */
  private async forgetReminders(scheduler: LocalSchedulerService): Promise<void> {
    try {
      const { readForgottenReminders, writeForgottenReminders } = await import("@stella/node-shared/storage/forget-chats");
      const dataDir = this.options.initializeParams.stellaDataDirPath;
      const conversationIds = await readForgottenReminders(dataDir);
      if (conversationIds.length === 0) return;
      scheduler.forgetReminders(conversationIds);
      await writeForgottenReminders(dataDir, []);
    } catch (error) {
      console.warn("[schedules] couldn't take out the reminders of removed chats", error);
    }
  }
  async createBackgroundAgent(payload: unknown) {
    return await this.requestWorker(
      METHOD_NAMES.INTERNAL_WORKER_CREATE_BACKGROUND_AGENT,
      payload,
      {
        ensureWorker: true,
        recordActivity: true,
      },
    );
  }
  async webSearch(query: string, options?: Record<string, unknown>) {
    return await this.requestWorker(
      METHOD_NAMES.INTERNAL_WORKER_WEB_SEARCH,
      { query, ...options },
      {
        ensureWorker: true,
        recordActivity: true,
      },
    );
  }
  async runOneShotCompletion(payload: unknown) {
    return await this.requestWorker(
      METHOD_NAMES.INTERNAL_WORKER_ONE_SHOT_COMPLETION,
      payload,
      {
        ensureWorker: true,
        recordActivity: true,
      },
    );
  }
  async cancelOneShotCompletion(payload: unknown) {
    return await this.requestWorker(
      METHOD_NAMES.INTERNAL_WORKER_ONE_SHOT_CANCEL,
      payload,
      {
        ensureWorker: false,
        recordActivity: false,
      },
    );
  }
  async persistVoiceTranscript(payload: unknown) {
    return await this.requestWorker(
      METHOD_NAMES.INTERNAL_WORKER_VOICE_PERSIST_TRANSCRIPT,
      payload,
      {
        ensureWorker: true,
        recordActivity: true,
      },
    );
  }
  async voiceOrchestratorChat(payload: unknown) {
    return await this.requestWorker(
      METHOD_NAMES.INTERNAL_WORKER_VOICE_ORCHESTRATOR_CHAT,
      payload,
      {
        ensureWorker: true,
        recordActivity: true,
      },
    );
  }
  async voiceOrchestratorConfig(payload: unknown) {
    return await this.requestWorker(
      METHOD_NAMES.INTERNAL_WORKER_VOICE_ORCHESTRATOR_CONFIG,
      payload,
      {
        ensureWorker: true,
        recordActivity: true,
      },
    );
  }
  async voiceExecuteTool(payload: unknown) {
    return await this.requestWorker(
      METHOD_NAMES.INTERNAL_WORKER_VOICE_EXECUTE_TOOL,
      payload,
      {
        ensureWorker: true,
        recordActivity: true,
      },
    );
  }
  async getOrCreateDefaultConversationId() {
    return await this.requestWorker(
      METHOD_NAMES.INTERNAL_WORKER_LOCAL_CHAT_GET_OR_CREATE_DEFAULT,
      undefined,
      { ensureWorker: true, recordActivity: false },
    );
  }
  async listLocalChatEvents(payload: unknown) {
    return await this.requestWorker(
      METHOD_NAMES.INTERNAL_WORKER_LOCAL_CHAT_LIST_EVENTS,
      payload,
      { ensureWorker: true, recordActivity: false },
    );
  }
  private async runCloudWatchCheck(params: Record<string, unknown>): Promise<ScheduleCheckAnswer> {
    const script = typeof params.script === "string" ? params.script : "";
    if (!script.trim()) return { ok: false, error: "The check came without its script.", notRun: true };
    const { runModuleCheck } = await import("../kernel/shared/schedule-scripts.js");
    try {
      return await runModuleCheck(
        {
          script,
          stateJson: typeof params.stateJson === "string" ? params.stateJson : null,
          ...(params.event !== undefined ? { event: params.event } : {}),
        },
        path.join(this.options.initializeParams.stellaDataDirPath, "tmp", "watch-checks"),
      );
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error), notRun: true };
    }
  }
  async getCloudSchedulesAsync(): Promise<CloudSchedules> {
    if (!this.cloudSchedules) {
      const { createCloudSchedules } = await import("./cloud-schedules.js");
      this.cloudSchedules ??= createCloudSchedules({
        getClient: () =>
          this.getConfiguredHostAuthToken()
            ? this.ensureHostBackendClient()
            : null,
        getDeviceId: () => this.deviceIdentity?.deviceId,
      });
    }
    return this.cloudSchedules;
  }
  async listCronJobs(options?: { jobId?: string }) {
    return await this.asScheduleOwner(() => this.listCronJobsForAccount(options));
  }
  private async listCronJobsForAccount(options?: { jobId?: string }) {
    const scheduler = this.options.disableLocalScheduler
      ? null
      : await this.ensureSchedulerAsync().catch(() => null);
    const local = scheduler?.listCronJobs() ?? [];
    const cloudSchedules = await this.getCloudSchedulesAsync();
    const cloud: LocalCronJobRecord[] = await cloudSchedules
      .list()
      .catch(() => []);
    const jobId = typeof options?.jobId === "string" ? options.jobId : "";
    if (jobId && isCloudScheduleId(jobId) && !cloud.some((job) => job.id === jobId)) {
      const one = await cloudSchedules
        .get(jobId)
        .catch(() => null);
      if (one) cloud.push(one);
    }
    return [...cloud, ...local];
  }
  async listCronJobsForWake(threadId?: string): Promise<{ jobs: LocalCronJobRecord[]; complete: boolean }> {
    return await this.asScheduleOwner(() => this.readWakeJobs(threadId));
  }
  private async readWakeJobs(threadId?: string): Promise<{ jobs: LocalCronJobRecord[]; complete: boolean }> {
    const localEnabled = !this.options.disableLocalScheduler;
    const scheduler = localEnabled
      ? await this.ensureSchedulerAsync().catch(() => null)
      : null;
    const localComplete = !localEnabled || (scheduler !== null && !scheduler.hasHeldWakers(threadId));
    const local = scheduler?.listCronJobs() ?? [];
    const signedIn = Boolean(this.configCache.hasConnectedAccount);
    if (signedIn && !this.getConfiguredHostAuthToken()) return { jobs: local, complete: false };
    try {
      return {
        jobs: [...(await (await this.getCloudSchedulesAsync()).list()), ...local],
        complete: localComplete,
      };
    } catch (error) {
      console.warn("[schedules] the cloud's schedules could not be listed", error);
      return { jobs: local, complete: !signedIn && localComplete };
    }
  }
  async addCronJob(input: LocalCronJobCreateInput) {
    return await this.asScheduleOwner(() => this.addCronJobForAccount(input));
  }
  private async addCronJobForAccount(input: LocalCronJobCreateInput) {
    const { isCloudSchedulePayload } = await import("./cloud-schedules.js");
    if (isCloudSchedulePayload(input.payload)) {
      const signedIn = this.configCache.hasConnectedAccount;
      if (signedIn && this.configCache.cloudSyncEnabled !== false) {
        return await (await this.getCloudSchedulesAsync()).add(input);
      }
      if (input.payload.kind === "watch" && input.payload.runsOn === "either" && !input.payload.on && input.payload.script) {
        const { writeModuleCheckScript, scheduleScriptsDir } = await import("../kernel/shared/schedule-scripts.js");
        const { script, runsOn: _either, ...payload } = input.payload;
        const scriptPath = writeModuleCheckScript(
          scheduleScriptsDir(this.options.initializeParams.stellaDataDirPath),
          input.name,
          script,
        );
        try {
          return await (await this.ensureSchedulerAsync()).addCronJob({ ...input, payload: { ...payload, scriptPath } });
        } catch (error) {
          await fs.rm(scriptPath, { force: true }).catch(() => undefined);
          throw error;
        }
      }
      if (input.payload.kind === "watch") {
        throw new Error(
          input.payload.on
            ? `${signedIn ? "Chats are kept only on this computer" : "Stella is signed out"}, and a watch on a ${input.payload.on.source === "gmail" ? "Gmail inbox" : "webhook"} runs in Stella's cloud. On this computer a watch can run on a command, a file, a stream or an MCP server (runsOn "computer").`
            : `${signedIn ? "Chats are kept only on this computer" : "Stella is signed out"}, so schedules live only on this computer: add the watch with runsOn "computer".`,
        );
      }
    }
    return (await this.ensureSchedulerAsync()).addCronJob(input);
  }
  async listHeartbeats() {
    return await this.asScheduleOwner(() => this.listHeartbeatsForAccount());
  }
  private async listHeartbeatsForAccount() {
    return (await this.ensureSchedulerAsync()).listHeartbeats();
  }
  async runCronJob(jobId: string) {
    return await this.asScheduleOwner(() => this.runCronJobForAccount(jobId));
  }
  private async runCronJobForAccount(jobId: string) {
    if (isCloudScheduleId(jobId)) {
      return await (await this.getCloudSchedulesAsync()).runNow(jobId);
    }
    return (await this.ensureSchedulerAsync()).runCronJob(jobId);
  }
  async removeCronJob(jobId: string) {
    return await this.asScheduleOwner(() => this.removeCronJobForAccount(jobId));
  }
  private async removeCronJobForAccount(jobId: string) {
    if (isCloudScheduleId(jobId)) {
      return await (await this.getCloudSchedulesAsync()).remove(jobId);
    }
    const scheduler = await this.ensureSchedulerAsync();
    const aimed = this.localScheduleAimedAtTask(jobId);
    const removed = scheduler.removeCronJob(jobId);
    if (aimed && (await removed)) this.tellWaitingScheduleGone(aimed, "removed");
    return removed;
  }
  async updateCronJob(jobId: string, patch: LocalCronJobUpdatePatch) {
    return await this.asScheduleOwner(() => this.updateCronJobForAccount(jobId, patch));
  }
  private async updateCronJobForAccount(jobId: string, patch: LocalCronJobUpdatePatch) {
    if (isCloudScheduleId(jobId)) {
      return await (await this.getCloudSchedulesAsync()).update(jobId, patch);
    }
    const scheduler = await this.ensureSchedulerAsync();
    const aimed = this.localScheduleAimedAtTask(jobId);
    const updated = await scheduler.updateCronJob(jobId, patch);
    const still = updated?.payload.kind === "task" || updated?.payload.kind === "watch" ? updated.payload.threadId : undefined;
    if (aimed && updated && (!updated.enabled || still !== aimed.threadId)) {
      this.tellWaitingScheduleGone(aimed, updated.enabled ? "removed" : "paused");
    }
    return updated;
  }
  private localScheduleAimedAtTask(jobId: string): { jobId: string; name: string; threadId: string } | undefined {
    const job = this.schedulerService?.listCronJobs().find((entry) => entry.id === jobId);
    const payload = job?.payload;
    if (!job?.enabled || !payload || (payload.kind !== "task" && payload.kind !== "watch") || !payload.threadId) return undefined;
    return { jobId, name: job.name, threadId: payload.threadId };
  }
  private tellWaitingScheduleGone(aimed: { jobId: string; name: string; threadId: string }, change: "removed" | "paused") {
    void this.messageAgent({
      threadId: aimed.threadId,
      messageId: `schedule-gone:${aimed.jobId}:${Date.now()}`,
      text: scheduleGoneText(aimed.name, change),
    }).catch(() => undefined);
  }
  async upsertHeartbeat(input: LocalHeartbeatUpsertInput) {
    return await this.asScheduleOwner(() => this.upsertHeartbeatForAccount(input));
  }
  private async upsertHeartbeatForAccount(input: LocalHeartbeatUpsertInput) {
    return (await this.ensureSchedulerAsync()).upsertHeartbeat(input);
  }
  async runHeartbeat(conversationId: string) {
    return await this.asScheduleOwner(() => this.runHeartbeatForAccount(conversationId));
  }
  private async runHeartbeatForAccount(conversationId: string) {
    return (await this.ensureSchedulerAsync()).runHeartbeat(conversationId);
  }
  async listConversationEvents(payload: {
    conversationId: string;
    maxItems?: number;
  }) {
    return await this.asScheduleOwner(() => this.listConversationEventsForAccount(payload));
  }
  private async listConversationEventsForAccount(payload: {
    conversationId: string;
    maxItems?: number;
  }) {
    return (await this.ensureSchedulerAsync()).listConversationEvents(
      payload.conversationId,
      payload.maxItems,
    );
  }
  async killAllShells() {
    return await this.requestWorker(
      METHOD_NAMES.INTERNAL_WORKER_KILL_ALL_SHELLS,
      undefined,
      { ensureWorker: false, recordActivity: true },
    );
  }
  async driveKeepState(paths: string[]): Promise<import("@stella/contracts/drive-keep").DriveKeepSnapshot> {
    // Until the app has said who is signed in here (and a signed-in app has handed over its token), the runtime's
    // Drive sync stands on the signed-out local Drive and would say every file stays here: not an answer yet.
    const signedIn = this.configCache.hasConnectedAccount;
    if (signedIn === undefined || (signedIn && (!this.getConfiguredHostAuthToken() || !this.getConfiguredHostBackendUrl()))) {
      return { onDemand: false, states: [], pending: true };
    }
    // The account reaches the worker a moment after it is recorded here; asked before that, its Drive sync would answer
    // for the signed-out local Drive.
    let timer: HostTimerHandle | undefined;
    const settled = await Promise.race([
      this.configuring.then(() => true),
      new Promise<false>((resolve) => {
        timer = forkDelayed(DRIVE_KEEP_CONFIG_WAIT_MS, () => resolve(false));
      }),
    ]);
    timer?.cancel();
    if (!settled) return { onDemand: false, states: [], pending: true };
    return await this.requestWorker<import("@stella/contracts/drive-keep").DriveKeepSnapshot>(
      METHOD_NAMES.INTERNAL_WORKER_DRIVE_KEEP_STATE,
      { paths },
      { ensureWorker: true, recordActivity: false },
    );
  }
  /** Downloads Drive paths kept online only (waking the runtime), so a program opening them by path gets the file. */
  async driveEnsureLocal(paths: string[]) {
    type Result = import("../kernel/drive-sync/drive-sync.js").DriveLocalResult;
    // Only placeholders and files not here yet need the runtime, so opening a file that is already here never wakes it.
    const folder = path.join(this.options.initializeParams.stellaDataDirPath, "drive");
    const needed: string[] = [];
    const results: Result[] = [];
    for (const given of paths) {
      const resolved = path.resolve(folder, given);
      const rel = path.relative(folder, resolved);
      const inside = rel && !rel.startsWith("..") && !path.isAbsolute(rel);
      const stat = inside ? await fs.lstat(path.join(folder, rel)).catch(() => null) : null;
      if (inside && (!stat || (stat.isFile() && (await isDrivePlaceholder(resolved, stat))))) needed.push(resolved);
      else results.push({ path: given, state: inside ? "local" : "not-in-drive" });
    }
    if (needed.length === 0) return results;
    return [
      ...results,
      ...(await this.requestWorker<Result[]>(
        METHOD_NAMES.INTERNAL_WORKER_DRIVE_ENSURE_LOCAL,
        { paths: needed },
        { ensureWorker: true, recordActivity: true },
      )),
    ];
  }
  async driveNotices(close?: number): Promise<import("@stella/contracts/drive-keep").DriveNotices> {
    return await this.requestWorker(METHOD_NAMES.INTERNAL_WORKER_DRIVE_NOTICES, { close }, { ensureWorker: true, recordActivity: false });
  }
  async driveSetKept(paths: string[], kept: boolean) {
    return await this.requestWorker<{ ok: boolean }>(
      METHOD_NAMES.INTERNAL_WORKER_DRIVE_SET_KEPT,
      { paths, kept },
      { ensureWorker: true, recordActivity: true },
    );
  }
  async resumeUpkeep() {
    return await this.requestWorker(
      METHOD_NAMES.INTERNAL_WORKER_UPKEEP_RESUME,
      undefined,
      { ensureWorker: true, recordActivity: false },
    );
  }
  ensureScheduler() {
    if (!this.schedulerService) {
      throw createRuntimeUnavailableError("Local scheduler is not available.");
    }
    return this.schedulerService;
  }
  async ensureSchedulerAsync(): Promise<LocalSchedulerService> {
    if (this.schedulerService) return this.schedulerService;
    if (this.options.disableLocalScheduler || !this.started) {
      throw createRuntimeUnavailableError("Local scheduler is not available.");
    }
    const generation = this.schedulerGeneration;
    let scheduler: LocalSchedulerService | null;
    try {
      scheduler = await this.startLocalSchedulerNow(generation);
    } catch (error) {
      this.scheduleLocalSchedulerRetry(generation);
      throw error;
    }
    if (!scheduler) {
      throw createRuntimeUnavailableError("Local scheduler is not available.");
    }
    return scheduler;
  }
  private scheduleLocalSchedulerRetry(generation: number): void {
    if (
      !this.started ||
      this.options.disableLocalScheduler ||
      generation !== this.schedulerGeneration ||
      this.schedulerService ||
      this.schedulerStartTimer ||
      this.schedulerRetryAttempt >= LOCAL_SCHEDULER_MAX_RETRIES
    ) {
      return;
    }
    const delayMs = Math.min(
      LOCAL_SCHEDULER_RETRY_MAX_MS,
      LOCAL_SCHEDULER_RETRY_BASE_MS * 2 ** this.schedulerRetryAttempt,
    );
    this.schedulerRetryAttempt += 1;
    this.scheduleLocalSchedulerStart(generation, delayMs);
  }
  private scheduleLocalSchedulerStart(generation: number, delayMs: number): void {
    if (this.schedulerStartTimer) {
      this.schedulerStartTimer.cancel();
      this.schedulerStartTimer = null;
    }
    this.schedulerStartTimer = forkDelayed(delayMs, () => {
      this.schedulerStartTimer = null;
      if (!this.started || generation !== this.schedulerGeneration || this.schedulerService) {
        return;
      }
      void this.startLocalSchedulerNow(generation).catch((error) => {
        console.warn(
          "[runtime-host] Local scheduler failed to start; scheduling retry:",
          error instanceof Error ? error.message : String(error),
        );
        this.scheduleLocalSchedulerRetry(generation);
      });
    });
  }
  private startLocalSchedulerNow(generation: number): Promise<LocalSchedulerService | null> {
    if (this.schedulerService) return Promise.resolve(this.schedulerService);
    if (this.schedulerInitPromise) return this.schedulerInitPromise;
    if (this.schedulerStartTimer) {
      this.schedulerStartTimer.cancel();
      this.schedulerStartTimer = null;
    }
    const initPromise = (async (): Promise<LocalSchedulerService | null> => {
      const { LocalSchedulerService } = await import("../kernel/local-scheduler-service.js");
      if (!this.started || generation !== this.schedulerGeneration) {
        return null;
      }
      if (this.schedulerService) return this.schedulerService;
      const showNotificationHandler = this.options.hostHandlers.showNotification;
      let scheduler: LocalSchedulerService | null = null;
      let subscription: (() => void) | null = null;
      try {
        scheduler = new LocalSchedulerService({
          stellaDataDir: this.options.initializeParams.stellaDataDirPath,
          stellaAppDir: this.options.initializeParams.stellaAppDir,
          getScriptAuthEnv: async () => {
            const [auth, { createScheduleScriptAuthEnv }] = await Promise.all([
              this.options.hostHandlers.getScheduleScriptAuth?.(),
              import("../kernel/shared/schedule-scripts.js"),
            ]);
            return createScheduleScriptAuthEnv(
              isOtherAccounts(auth?.authToken) ? null : auth,
              this.getConfiguredHostBackendUrl(),
            );
          },
          runnerTarget: {
            getRunner: () => ({
              runAutomationTurn: async (payload) =>
                await this.requestWorker<RuntimeAutomationTurnResult>(
                  METHOD_NAMES.INTERNAL_WORKER_RUN_AUTOMATION,
                  forWorkOfNow(payload),
                  {
                    ensureWorker: true,
                    recordActivity: true,
                    rpc: AGENT_RUN_RPC_OPTIONS,
                  },
                ),
              tellStella: async ({ conversationId, noteId, text }) => {
                const client = this.getConfiguredHostAuthToken()
                  ? this.ensureHostBackendClient()
                  : null;
                if (!client) throw new Error("Sign in to Stella to reach it from this computer.");
                await client.call("schedules.tellStella", { conversationId, noteId, text });
              },
              startAgent: async ({ conversationId, key, description, prompt, model }) =>
                await this.createBackgroundAgent(
                  forWorkOfNow({
                    conversationId,
                    threadId: key,
                    description,
                    prompt,
                    scheduled: true,
                    ...(model ? { requestedModel: model } : {}),
                  }),
                ),
              messageAgent: (message) => this.messageAgent(forWorkOfNow(message)),
            }),
          },
          ...(showNotificationHandler
            ? {
                showNotification: ({ title, body }) => {
                  void showNotificationHandler({ title, body });
                },
              }
            : {}),
        });
        scheduler.start();
        if (!this.started || generation !== this.schedulerGeneration) {
          scheduler.stop();
          return null;
        }
        subscription = scheduler.subscribe(() => {
          this.events.emit("schedule-updated", undefined);
        });
        this.schedulerService = scheduler;
        this.schedulerSubscription = subscription;
        this.schedulerRetryAttempt = 0;
        this.tellSchedulerAccount();
        this.resubscribeCloudSchedules();
        void this.forgetReminders(scheduler);
        return scheduler;
      } catch (error) {
        subscription?.();
        try {
          scheduler?.stop();
        } catch {
        }
        if (this.schedulerService === scheduler) {
          this.schedulerService = null;
        }
        if (this.schedulerSubscription === subscription) {
          this.schedulerSubscription = null;
        }
        throw error;
      }
    })().finally(() => {
      if (this.schedulerInitPromise === initPromise) {
        this.schedulerInitPromise = null;
      }
    });
    this.schedulerInitPromise = initPromise;
    return initPromise;
  }
  async initializeHostServices() {
    await this.stopHostServices();
    const identityStartedAt = performance.now();
    this.deviceIdentity = await this.options.hostHandlers.getDeviceIdentity();
    const dbStartedAt = performance.now();
    const HostDatabase = loadSqliteDatabaseCtorSync();
    const hostDatabasePath = getDesktopDatabasePath(
      this.options.initializeParams.stellaDataDirPath,
    );
    const hostDatabase = new SqliteConnection(new HostDatabase(hostDatabasePath));
    const dbInit = initializeDesktopDatabase(hostDatabase);
    checkpointConnectionOffThread(hostDatabase, hostDatabasePath);
    getFileLogger()?.process("host.services-init.timing", {
      deviceIdentityMs: Math.round(dbStartedAt - identityStartedAt),
      dbInitMs: Math.round(performance.now() - dbStartedAt),
      dbFromVersion: dbInit.fromVersion,
      dbToVersion: dbInit.toVersion,
      dbMigrated: dbInit.migrated,
    });
    this.hostDatabase = hostDatabase;
    this.hostReady = true;
    if (this.options.disableLocalScheduler || this.options.activation) {
      return;
    }
    this.scheduleLocalSchedulerStart(this.schedulerGeneration, LOCAL_SCHEDULER_DEFER_MS);
  }
  noteRestarting(): void {
    this.hostExecutionPlacementBridge?.noteRestarting();
  }

  async stopHostServices(options?: { restarting?: boolean; sleeping?: boolean }) {
    this.schedulerGeneration += 1;
    this.schedulerRetryAttempt = 0;
    if (this.schedulerStartTimer) {
      this.schedulerStartTimer.cancel();
      this.schedulerStartTimer = null;
    }
    this.schedulerInitPromise = null;
    for (const placed of this.placedDispatchByRunId.values()) {
      placed.subscription?.unsubscribe();
    }
    this.placedDispatchByRunId.clear();
    this.placements.clear();
    this.cancelHostExecutionPlacementRetry();
    await this.hostExecutionPlacementSyncQueue;
    await this.hostExecutionPlacementBridge?.stop(
      options?.sleeping
        ? { sleeping: true }
        : options?.restarting
          ? { restarting: true }
          : undefined,
    );
    this.hostExecutionPlacementBridge = null;
    this.machineWatch?.cancel();
    this.machineWatch = undefined;
    this.hostDatabase?.close();
    this.hostDatabase = null;
    this.disposeHostBackendClient();
    this.hostAccountServicesKey = null;
    this.schedulerSubscription?.();
    this.schedulerSubscription = null;
    this.cloudScheduleUnsubscribe?.();
    this.cloudScheduleUnsubscribe = null;
    this.schedulerService?.stop();
    this.schedulerService = null;
  }
  async googleWorkspaceGetAuthStatus() {
    return await this.requestWorker(
      METHOD_NAMES.INTERNAL_WORKER_GOOGLE_WORKSPACE_AUTH_STATUS,
      undefined,
      {
        ensureWorker: true,
        recordActivity: false,
      },
    );
  }
  async googleWorkspaceConnect() {
    return await this.requestWorker(
      METHOD_NAMES.INTERNAL_WORKER_GOOGLE_WORKSPACE_CONNECT,
      undefined,
      {
        ensureWorker: true,
        recordActivity: true,
        retryOnceOnDisconnect: true,
      },
    );
  }
  async googleWorkspaceDisconnect() {
    return await this.requestWorker(
      METHOD_NAMES.INTERNAL_WORKER_GOOGLE_WORKSPACE_DISCONNECT,
      undefined,
      { ensureWorker: true, recordActivity: true },
    );
  }
  async answerRemoteExecutionRequest(
    params: { allow?: unknown } | null | undefined,
  ) {
    const allow = Boolean(params && params.allow);
    const bridge = this.hostExecutionPlacementBridge;
    if (!bridge) {
      throw new Error("Execution placement is not running on this computer.");
    }
    await bridge.answerRemoteExecutionRequest(allow);
    return { allow };
  }
  buildWorkerInitializationState() {
    return {
      protocolVersion: STELLA_RUNTIME_PROTOCOL_VERSION,
      stellaAppDir: this.options.initializeParams.stellaAppDir,
      stellaDataDirPath: this.options.initializeParams.stellaDataDirPath,
      stellaWorkspacePath: this.options.initializeParams.stellaWorkspacePath,
      authToken: this.configCache.authToken ?? null,
      account: this.accountHere(),
      backendUrl: this.configCache.backendUrl ?? null,
      hasConnectedAccount: this.configCache.hasConnectedAccount ?? false,
      cloudSyncEnabled: this.configCache.cloudSyncEnabled ?? false,
      localLlmCredentialsUpdatedAt:
        this.configCache.localLlmCredentialsUpdatedAt ?? null,
    };
  }
  async requestWorker<TResult = unknown>(
    method: string,
    params: unknown,
    options: WorkerRequestOptions,
  ): Promise<TResult> {
    return await this.workerController.request(async (peer) => {
      const result = await peer.request<TResult>(method, params, options?.rpc);
      this.workerHealthCache = null;
      return result;
    }, options);
  }
  async getWorkerHealth(args: { ensureWorker: boolean }) {
    return await this.workerController.getHealth(args);
  }
  async buildHealthSnapshot(prefetchedWorkerHealth?: WorkerHealthSnapshot | null) {
    const workerHealth =
      prefetchedWorkerHealth !== undefined
        ? prefetchedWorkerHealth
        : await this.getWorkerHealth({
            ensureWorker: false,
          }).catch(() => null);
    return {
      ready: this.hostReady,
      hostPid: process.pid,
      workerPid: workerHealth?.pid ?? null,
      workerRunning:
        this.workerController.getState() === "running" ||
        this.workerController.getState() === "starting",
      workerGeneration: this.workerGeneration,
      deviceId: workerHealth?.deviceId ?? this.deviceIdentity?.deviceId ?? null,
      ...(this.hasPendingWorkerRestartIntent()
        ? { pendingWorkerRestart: true }
        : {}),
      busy: workerHealth?.piBusy === true,
      accountBusy: workerHealth?.piAccountBusy === true,
      replying: workerHealth?.piReplying === true,
      answering: workerHealth?.piAnswering === true,
    };
  }
  fenceWorkerPeer(peer: JsonRpcPeer): WorkerPeerRegistrar {
    const isLive = () => this.workerController.getConnection()?.peer === peer;
    const generation = this.workerGeneration + 1;
    const noteDrop = (kind: string, method: string) => {
      this.staleWorkerFrameDrops += 1;
      getFileLogger()?.process("host.stale-worker-frame-dropped", {
        kind,
        method,
        generation,
        currentGeneration: this.workerGeneration,
        totalDropped: this.staleWorkerFrameDrops,
      });
    };
    return {
      registerRequestHandler: (method, handler) => {
        peer.registerRequestHandler(method, async (params) => {
          if (!isLive()) {
            noteDrop("request", method);
            throw createRuntimeUnavailableError(
              "This runtime worker connection was replaced; the request was dropped.",
            );
          }
          return await handler(params);
        });
      },
      registerNotificationHandler: (method, handler) => {
        peer.registerNotificationHandler(method, (params) => {
          if (!isLive()) {
            noteDrop("notification", method);
            return;
          }
          return handler(params);
        });
      },
    };
  }
  registerHostHandlers(peer: WorkerPeerRegistrar) {
    /** A request a chat's work makes names its account, and is served only while nobody else is signed in. */
    const forWork = (method: string, handler: WorkerRequestHandler) =>
      peer.registerRequestHandler(method, async (params) => {
        const workAccount = typeof params?.workAccount === "string" ? params.workAccount : undefined;
        if (isOtherAccounts(this.getConfiguredHostAuthToken(), workAccount)) throw new OtherAccountError();
        return await inWorkAs(workAccount, () => handler(params));
      });
    const forSchedules = (method: string, handler: WorkerRequestHandler) =>
      forWork(method, async (params) => {
        const { workAccount, ...own } = (params ?? {}) as { workAccount?: string };
        const answer = await handler(own);
        if (workAccount && isOtherAccounts(this.getConfiguredHostAuthToken())) throw new OtherAccountError();
        return answer;
      });
    peer.registerRequestHandler(
      METHOD_NAMES.HOST_DEVICE_IDENTITY_GET,
      async () => {
        if (!this.deviceIdentity) {
          this.deviceIdentity =
            await this.options.hostHandlers.getDeviceIdentity();
        }
        return this.deviceIdentity;
      },
    );
    peer.registerRequestHandler(
      METHOD_NAMES.HOST_LINKED_FILE_COPY_PERMISSION,
      async () => (await this.options.hostHandlers.requestLinkedFileCopyPermission?.()) === true,
    );
    peer.registerRequestHandler(
      METHOD_NAMES.HOST_RUNTIME_AUTH_REFRESH,
      async (params) => {
        return (
          (await this.options.hostHandlers.requestRuntimeAuthRefresh?.(
            params,
          )) ?? {
            authenticated: false,
            token: null,
            hasConnectedAccount: false,
            reason: "signed_out",
          }
        );
      },
    );
    peer.registerRequestHandler(HOST_CHALLENGE_TOKEN_METHOD, async () => {
      return (await this.options.hostHandlers.getChallengeToken?.()) ?? null;
    });
    peer.registerRequestHandler(HOST_DEVICE_SIGNING_METHOD, async (params) => {
      const input = typeof params?.input === "string" ? params.input : "";
      if (!input || input.length > MAX_DEVICE_SIGNING_INPUT_LENGTH) {
        throw new Error("Invalid Stella device signing input.");
      }
      if (!isDelegatedDeviceSigningInput(input)) {
        throw new Error(
          "Blocked device signing input outside the DPoP contract.",
        );
      }
      if (!this.options.hostHandlers.signDeviceInput) {
        throw new Error("Stella device signing is not available.");
      }
      return await this.options.hostHandlers.signDeviceInput(
        input,
        params?.hybrid === true ? { hybrid: true } : undefined,
      );
    });
    forWork(
      METHOD_NAMES.HOST_ASK_USER_REQUEST,
      async (params) => {
        return await this.options.hostHandlers.askUser(params);
      },
    );
    peer.registerRequestHandler(
      METHOD_NAMES.HOST_ASK_USER_CANCEL,
      async (params) => {
        if (!this.options.hostHandlers.cancelUserAsk) return { ok: false };
        return await this.options.hostHandlers.cancelUserAsk(params);
      },
    );
    forWork(
      METHOD_NAMES.HOST_SECURE_INPUT_REQUEST,
      async (params) => {
        return await this.options.hostHandlers.requestSecureInput(params);
      },
    );
    forWork(
      METHOD_NAMES.HOST_SECURE_VALUE_USE,
      async (params) => {
        return await this.options.hostHandlers.useSecureValue(params);
      },
    );
    forWork(
      METHOD_NAMES.HOST_SECURE_VALUE_REVEAL_FOR_FILL,
      async (params) => {
        if (!this.options.hostHandlers.revealSecureValueForFill) {
          return {
            ok: false,
            error: "This computer cannot fill stored values into a browser.",
          };
        }
        return await this.options.hostHandlers.revealSecureValueForFill(params);
      },
    );
    peer.registerRequestHandler(
      METHOD_NAMES.HOST_LLM_CREDENTIALS_REQUEST,
      async (params) => {
        if (!this.options.hostHandlers.requestLlmCredentials) {
          return { ok: false, reason: "unsupported" };
        }
        return await this.options.hostHandlers.requestLlmCredentials(params);
      },
    );
    peer.registerRequestHandler(
      METHOD_NAMES.HOST_CONNECTOR_TOKEN_STORE_REQUEST,
      async (params) => {
        if (!this.options.hostHandlers.requestConnectorTokenStore) {
          return { ok: false, reason: "unsupported" };
        }
        return await this.options.hostHandlers.requestConnectorTokenStore(
          params,
        );
      },
    );
    peer.registerRequestHandler(
      METHOD_NAMES.HOST_CONNECTOR_CREDENTIAL_REQUEST,
      async (params) => {
        if (!this.options.hostHandlers.requestConnectorCredential) {
          return { ok: false, reason: "unsupported" };
        }
        return await this.options.hostHandlers.requestConnectorCredential(
          params,
        );
      },
    );
    peer.registerRequestHandler(
      METHOD_NAMES.HOST_EXECUTION_DESTINATION_SWITCH,
      async (params) => {
        return await this.switchExecutionDestination(params);
      },
    );
    peer.registerRequestHandler(
      METHOD_NAMES.HOST_PI_BRAIN_NOTE,
      async (params) => {
        return await this.placePiBrainNote(params);
      },
    );
    forWork(
      METHOD_NAMES.HOST_CONNECTOR_CONNECT_REQUEST,
      async (params) => {
        if (!this.options.hostHandlers.requestConnectorConnection) {
          return { ok: false, reason: "unsupported" };
        }
        return await this.options.hostHandlers.requestConnectorConnection(
          params,
        );
      },
    );
    peer.registerRequestHandler(
      METHOD_NAMES.HOST_CONNECTOR_CONNECT_CANCEL,
      async (params) => {
        if (!this.options.hostHandlers.cancelConnectorConnection) {
          return { ok: false };
        }
        const offerId =
          params && typeof params === "object"
            ? String(params.offerId ?? "")
            : "";
        if (!offerId) return { ok: false };
        return await this.options.hostHandlers.cancelConnectorConnection({
          offerId,
        });
      },
    );
    peer.registerRequestHandler(
      METHOD_NAMES.HOST_BROWSER_EXTENSION_CONNECT_REQUEST,
      async (params) => {
        if (!this.options.hostHandlers.requestBrowserExtensionConnect) {
          return { ok: false, reason: "unsupported" };
        }
        return await this.options.hostHandlers.requestBrowserExtensionConnect(
          params,
        );
      },
    );
    peer.registerRequestHandler(
      METHOD_NAMES.HOST_DISPLAY_UPDATE,
      async (params) => {
        await this.options.hostHandlers.displayUpdate(
          parseDisplayUpdateParams(params),
        );
        return { ok: true };
      },
    );
    peer.registerRequestHandler(
      METHOD_NAMES.HOST_SYSTEM_REQUEST_PERMISSION,
      async (params) => {
        const kind = String(params ?? "");
        if (kind !== "accessibility" && kind !== "accessibility-status" && kind !== "screen") {
          return {
            granted: false,
            alreadyGranted: false,
            reason: "unsupported",
          };
        }
        if (!this.options.hostHandlers.requestDesktopPermission) {
          return {
            granted: false,
            alreadyGranted: false,
            reason: "unsupported",
          };
        }
        return await this.options.hostHandlers.requestDesktopPermission(kind);
      },
    );
    peer.registerRequestHandler(
      METHOD_NAMES.HOST_COMPUTER_USE_SPAWN_AUTOMATION_DAEMON,
      async (params) => {
        if (!this.options.hostHandlers.spawnAutomationDaemon) {
          return { ok: false, reason: "unsupported" };
        }
        return await this.options.hostHandlers.spawnAutomationDaemon(
          params && typeof params === "object" ? params : {},
        );
      },
    );
    peer.registerRequestHandler(
      METHOD_NAMES.HOST_SYSTEM_OPEN_EXTERNAL,
      async (params) => {
        await this.options.hostHandlers.openExternal?.(String(params ?? ""));
        return { ok: true };
      },
    );
    peer.registerRequestHandler(METHOD_NAMES.HOST_WINDOW_SHOW, async () => {
      await this.options.hostHandlers.showWindow?.();
      return { ok: true };
    });
    peer.registerRequestHandler(METHOD_NAMES.HOST_WINDOW_FOCUS, async () => {
      await this.options.hostHandlers.focusWindow?.();
      return { ok: true };
    });
    forSchedules(
      METHOD_NAMES.INTERNAL_SCHEDULE_LIST_CRON_JOBS,
      async (params) => await this.listCronJobs(params && typeof params === "object" ? (params as { jobId?: string }) : undefined),
    );
    forSchedules(
      METHOD_NAMES.INTERNAL_SCHEDULE_LIST_WAKE_JOBS,
      async (params) => await this.listCronJobsForWake(params?.threadId),
    );
    forSchedules(
      METHOD_NAMES.INTERNAL_SCHEDULE_LIST_HEARTBEATS,
      async () => await this.listHeartbeats(),
    );
    forSchedules(
      METHOD_NAMES.INTERNAL_SCHEDULE_ADD_CRON_JOB,
      async (params) => await this.addCronJob(params),
    );
    forSchedules(
      METHOD_NAMES.INTERNAL_SCHEDULE_UPDATE_CRON_JOB,
      async (params) => {
        const payload = params;
        return await this.updateCronJob(payload.jobId, payload.patch);
      },
    );
    forSchedules(
      METHOD_NAMES.INTERNAL_SCHEDULE_REMOVE_CRON_JOB,
      async (params) => await this.removeCronJob(params.jobId),
    );
    forSchedules(
      METHOD_NAMES.INTERNAL_SCHEDULE_RUN_CRON_JOB,
      async (params) => await this.runCronJob(params.jobId),
    );
    forSchedules(
      METHOD_NAMES.INTERNAL_SCHEDULE_GET_HEARTBEAT_CONFIG,
      async (params) =>
        await (await this.ensureSchedulerAsync()).getHeartbeatConfig(params.conversationId),
    );
    forSchedules(
      METHOD_NAMES.INTERNAL_SCHEDULE_UPSERT_HEARTBEAT,
      async (params) => await (await this.ensureSchedulerAsync()).upsertHeartbeat(params),
    );
    forSchedules(
      METHOD_NAMES.INTERNAL_SCHEDULE_RUN_HEARTBEAT,
      async (params) =>
        await (await this.ensureSchedulerAsync()).runHeartbeat(params.conversationId),
    );
  }
  registerNotifications(peer: WorkerPeerRegistrar) {
    peer.registerNotificationHandler(
      NOTIFICATION_NAMES.RUNTIME_READY,
      (params) => {
        this.events.emit("runtime-ready", params);
      },
    );
    peer.registerNotificationHandler(
      NOTIFICATION_NAMES.RUNTIME_RELOADING,
      (params) => {
        this.events.emit("runtime-reloading", params);
      },
    );
    peer.registerNotificationHandler(
      NOTIFICATION_NAMES.RUNTIME_LAGGED,
      (params) => {
        this.events.emit("runtime-lagged", params);
      },
    );
    peer.registerNotificationHandler(
      NOTIFICATION_NAMES.VOICE_AGENT_EVENT,
      (params) => {
        this.events.emit("voice-agent-event", params);
      },
    );
    peer.registerNotificationHandler(
      NOTIFICATION_NAMES.LOCAL_CHAT_UPDATED,
      (params) => {
        const payload = params;
        this.events.emit("local-chat-updated", payload);
      },
    );
    peer.registerNotificationHandler(
      NOTIFICATION_NAMES.UPKEEP_CHOICE_CHANGED,
      () => {
        this.events.emit("upkeep-choice-changed", undefined);
      },
    );
    peer.registerNotificationHandler(
      NOTIFICATION_NAMES.PLAN_READINGS_CHANGED,
      () => {
        this.events.emit("plan-readings-changed", undefined);
      },
    );
    peer.registerNotificationHandler(
      NOTIFICATION_NAMES.PI_CHAT_EVENTS,
      (params) => {
        this.events.emit("pi-chat-events", params);
      },
    );
    peer.registerNotificationHandler(
      NOTIFICATION_NAMES.THREAD_TRANSCRIPT_UPDATED,
      (params) => {
        this.events.emit("thread-transcript-updated", params);
      },
    );
    peer.registerNotificationHandler(
      NOTIFICATION_NAMES.SCHEDULE_UPDATED,
      () => {
        this.events.emit("schedule-updated", undefined);
      },
    );
    peer.registerNotificationHandler(
      NOTIFICATION_NAMES.MODEL_CATALOG_UPDATED,
      (params) => {
        this.events.emit("model-catalog-updated", params);
      },
    );
    peer.registerNotificationHandler(
      NOTIFICATION_NAMES.ONE_SHOT_DELTA,
      (params) => {
        this.events.emit("one-shot-delta", params);
      },
    );
  }
}
const resolveDefaultWorkerEntryPath = (
  options: Pick<StellaRuntimeHostOptions, "workerEntryPath">,
) => {
  if (options.workerEntryPath) {
    return options.workerEntryPath;
  }
  return resolveRuntimeWorkerEntry({
    bunBinaryPath: process.env.STELLA_BUN_PATH?.trim() || undefined,
  }).path;
};
