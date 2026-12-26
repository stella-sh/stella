import { METHOD_NAMES } from "@stella/contracts/protocol";
import type { WorkerPeerLike } from "../peer-broker.js";
import { forkDelayed, type WorkerTimerHandle } from "../effect-runtime.js";
import * as HostBus from "./host-bus.js";
import * as ModelCatalog from "./model-catalog.js";
import * as RunnerModule from "./runner-module.js";
import * as WorkerSessions from "./sessions.js";
import {
  attachWorkerRpcHandlers,
  type WorkerRpcContext,
  type WorkerRpcHandlers,
} from "./rpc.js";
import { lifecycleHandlers } from "./handlers/lifecycle.js";

const lazyHandlerGroup = (
  methods: readonly string[],
  load: () => Promise<WorkerRpcHandlers>,
): WorkerRpcHandlers => {
  let pending: Promise<WorkerRpcHandlers> | undefined;
  const get = () =>
    (pending ??= load().catch((error: unknown) => {
      pending = undefined;
      throw error;
    }));
  const group: WorkerRpcHandlers = {};
  for (const method of methods) {
    group[method] = async (params, ctx) => {
      const handlers = await get();
      const handler = handlers[method];
      if (!handler) {
        throw new Error(`Missing runtime worker handler for ${method}.`);
      }
      return await handler(params, ctx);
    };
  }
  return group;
};

const lazyChatHandlers = lazyHandlerGroup(
  [METHOD_NAMES.INTERNAL_WORKER_SEND_AGENT_INPUT],
  async () => (await import("./handlers/chat.js")).chatHandlers,
);

const lazyRunsHandlers = lazyHandlerGroup(
  [
    METHOD_NAMES.INTERNAL_WORKER_RUN_AUTOMATION,
    METHOD_NAMES.INTERNAL_WORKER_CANCEL_PLACEMENT_AUTOMATION,
    METHOD_NAMES.INTERNAL_WORKER_RUN_BLOCKING_AGENT,
    METHOD_NAMES.INTERNAL_WORKER_STEER_BLOCKING_AGENT,
    METHOD_NAMES.INTERNAL_WORKER_DELIVER_AGENT_MESSAGE,
    METHOD_NAMES.INTERNAL_WORKER_STOP_LOCAL_AGENT,
    METHOD_NAMES.INTERNAL_WORKER_ERASE_AGENT_THREADS,
    METHOD_NAMES.INTERNAL_WORKER_TAKE_OVER_CLAUDE_SESSIONS,
    METHOD_NAMES.INTERNAL_WORKER_FORGOTTEN_CHATS,
    METHOD_NAMES.INTERNAL_WORKER_PLACEMENT_RECONCILED,
    METHOD_NAMES.INTERNAL_WORKER_CANCEL_BLOCKING_AGENT,
    METHOD_NAMES.INTERNAL_WORKER_CREATE_BACKGROUND_AGENT,
    METHOD_NAMES.INTERNAL_WORKER_WEB_SEARCH,
    METHOD_NAMES.INTERNAL_WORKER_ONE_SHOT_COMPLETION,
    METHOD_NAMES.INTERNAL_WORKER_ONE_SHOT_CANCEL,
  ],
  async () => (await import("./handlers/runs.js")).runsHandlers,
);

const lazyLocalChatHandlers = lazyHandlerGroup(
  [
    METHOD_NAMES.INTERNAL_WORKER_LOCAL_CHAT_GET_OR_CREATE_DEFAULT,
    METHOD_NAMES.INTERNAL_WORKER_LOCAL_CHAT_APPEND_EVENT,
    METHOD_NAMES.INTERNAL_WORKER_LOCAL_CHAT_LIST_EVENTS,
    METHOD_NAMES.INTERNAL_WORKER_LOCAL_CHAT_GET_EVENT_COUNT,
  ],
  async () => (await import("./handlers/local-chat.js")).localChatHandlers,
);

const lazyVoiceHandlers = lazyHandlerGroup(
  [
    METHOD_NAMES.INTERNAL_WORKER_VOICE_PERSIST_TRANSCRIPT,
    METHOD_NAMES.INTERNAL_WORKER_VOICE_ORCHESTRATOR_CHAT,
    METHOD_NAMES.INTERNAL_WORKER_VOICE_ORCHESTRATOR_CONFIG,
    METHOD_NAMES.INTERNAL_WORKER_VOICE_EXECUTE_TOOL,
  ],
  async () => (await import("./handlers/voice.js")).voiceHandlers,
);

const lazyMcpHandlers = lazyHandlerGroup(
  [METHOD_NAMES.INTERNAL_WORKER_MCP_DEVICE_REQUEST],
  async () => (await import("./handlers/mcp.js")).mcpHandlers,
);

const lazyRunnerOpsHandlers = lazyHandlerGroup(
  [
    METHOD_NAMES.INTERNAL_WORKER_KILL_ALL_SHELLS,
    METHOD_NAMES.INTERNAL_WORKER_LEAVE_DRIVE,
    METHOD_NAMES.INTERNAL_WORKER_UPKEEP_RESUME,
    METHOD_NAMES.INTERNAL_WORKER_GOOGLE_WORKSPACE_AUTH_STATUS,
    METHOD_NAMES.INTERNAL_WORKER_GOOGLE_WORKSPACE_CONNECT,
    METHOD_NAMES.INTERNAL_WORKER_GOOGLE_WORKSPACE_DISCONNECT,
    METHOD_NAMES.INTERNAL_WORKER_DRIVE_KEEP_STATE,
    METHOD_NAMES.INTERNAL_WORKER_DRIVE_SET_KEPT,
    METHOD_NAMES.INTERNAL_WORKER_DRIVE_NOTICES,
    METHOD_NAMES.INTERNAL_WORKER_DRIVE_ENSURE_LOCAL,
  ],
  async () => (await import("./handlers/runner-ops.js")).runnerOpsHandlers,
);

const lazyPiChatHandlers = lazyHandlerGroup(
  [METHOD_NAMES.INTERNAL_WORKER_PI_CHAT],
  async () => (await import("./handlers/pi-chat.js")).piChatHandlers,
);

const BOOT_TRIM_DELAY_MS = 5_000;
const IDLE_TRIM_DELAY_MS = 6_000;
const IDLE_TRIM_MIN_INTERVAL_MS = 30_000;

const reclaimBunMemory = (): void => {
  const bun = (globalThis as { Bun?: { gc?: (sync?: boolean) => void; shrink?: () => void } }).Bun;
  bun?.gc?.(true);
  bun?.shrink?.();
};

export const createRuntimeWorkerServer = (
  peer: WorkerPeerLike,
  options: { onActivity?: () => void; activation?: () => Promise<void> | undefined } = {},
): {
  verifyStartup: () => Promise<void>;
  interruptWork: () => Promise<void>;
  resumeWork: () => void;
  holdsWorkerAlive: () => boolean;
  hasWork: () => boolean;
  updateActivity: () => Promise<"ready" | "working" | "answering">;
  prefetchRunner: () => void;
  shutdown: () => Promise<void>;
} => {
  const hostBus = HostBus.make(peer);
  const runnerModule = RunnerModule.make();
  const modelCatalog = ModelCatalog.make(hostBus);
  const sessions = WorkerSessions.make({ hostBus, modelCatalog, runnerModule, activation: options.activation });
  const ctx: WorkerRpcContext = {
    hostBus,
    modelCatalog,
    runnerModule,
    sessions,
  };

  let shuttingDown = false;
  let idleTrimTimer: WorkerTimerHandle | null = null;
  let lastTrimAt = 0;

  const runIdleTrim = (): void => {
    idleTrimTimer = null;
    if (shuttingDown) return;
    if (sessions.holdsWorkerAlive() || sessions.hasWork()) {
      scheduleIdleTrim();
      return;
    }
    lastTrimAt = Date.now();
    try {
      sessions.current()?.storage?.db?.exec("PRAGMA shrink_memory;");
    } catch {
      // Best-effort SQLite page cache reclaim.
    }
    reclaimBunMemory();
  };

  const scheduleIdleTrim = (delayMs = IDLE_TRIM_DELAY_MS, force = false): void => {
    if (shuttingDown) return;
    const wait =
      force || lastTrimAt === 0
        ? delayMs
        : Math.max(delayMs, lastTrimAt + IDLE_TRIM_MIN_INTERVAL_MS - Date.now());
    idleTrimTimer?.cancel();
    idleTrimTimer = forkDelayed(wait, runIdleTrim);
  };

  attachWorkerRpcHandlers(
    peer,
    ctx,
    {
      ...lifecycleHandlers,
      ...lazyChatHandlers,
      ...lazyRunsHandlers,
      ...lazyLocalChatHandlers,
      ...lazyVoiceHandlers,
      ...lazyMcpHandlers,
      ...lazyRunnerOpsHandlers,
      ...lazyPiChatHandlers,
    },
    () => {
      scheduleIdleTrim();
      options.onActivity?.();
    },
  );

  const holdsWorkerAlive = (): boolean => sessions.holdsWorkerAlive();

  const interruptWork = (): Promise<void> => sessions.interruptWork();

  const resumeWork = (): void => sessions.resumeWork();

  const prefetchRunner = (): void => {
    forkDelayed(0, () => {
      runnerModule.prefetch();
    });
    scheduleIdleTrim(BOOT_TRIM_DELAY_MS, true);
  };

  const shutdown = async (): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    idleTrimTimer?.cancel();
    idleTrimTimer = null;
    modelCatalog.dispose();
    await sessions.shutdown();
  };

  const hasWork = (): boolean => sessions.hasWork();

  const verifyStartup = async () => {
    const session = sessions.current();
    if (!session) throw new Error("No worker session.");
    const runner = await session.runner.joined();
    await runner.waitUntilInitialized({ verifyStartup: true });
    if (shuttingDown || sessions.current() !== session) throw new Error("The runtime session changed during startup.");
  };

  const updateActivity = () => WorkerSessions.piUpdateActivity(sessions.current());
  return { verifyStartup, interruptWork, resumeWork, holdsWorkerAlive, hasWork, updateActivity, prefetchRunner, shutdown };
};
