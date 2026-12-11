import {
  METHOD_NAMES,
  STELLA_RUNTIME_PROTOCOL_VERSION,
  type AgentHealth,
} from "@stella/contracts/protocol";
import { BootTimeline } from "../../../observability/boot-timing.js";
import * as ModelCatalog from "../model-catalog.js";
import { isPiChatsBusy, isPiChatsReplying } from "../sessions.js";
import type { WorkerRpcHandlers } from "../rpc.js";
import type { WorkerInitializationState } from "../types.js";

export const lifecycleHandlers: WorkerRpcHandlers = {
  [METHOD_NAMES.INTERNAL_WORKER_INITIALIZE]: async (params, ctx) => {
    const timeline = new BootTimeline();
    // Subscribe to the model catalog off the critical initialize path;
    // sessions.ts awaits it before scheduleWarm, and listModels awaits it on demand.
    void ctx.modelCatalog.ensureSubscription().catch(() => undefined);
    return await ctx.sessions.initialize(params as WorkerInitializationState, {
      timeline,
    });
  },

  [METHOD_NAMES.INTERNAL_WORKER_CONFIGURE]: (params, ctx) =>
    ctx.sessions.configure(params as Partial<WorkerInitializationState>),

  [METHOD_NAMES.INTERNAL_WORKER_HEALTH]: async (_params, ctx) => {
    const session = ctx.sessions.current();
    const runner = session?.runnerCell.get() ?? null;
    const runnerReadyError = session?.runner.readyError() ?? null;
    const health =
      runner?.agentHealthCheck() ??
      ({
        ready: false,
        ...(runnerReadyError
          ? { reason: runnerReadyError }
          : { reason: "Stella runtime is still initializing" }),
      } satisfies AgentHealth);
    return {
      health,
      protocolVersion: STELLA_RUNTIME_PROTOCOL_VERSION,
      pid: process.pid,
      deviceId: session?.config.deviceId ?? null,
      piBusy: session ? isPiChatsBusy(session) : false,
      piReplying: session ? await isPiChatsReplying(session) : false,
    };
  },

  [METHOD_NAMES.RUNTIME_HEALTH]: (_params, ctx) => {
    const session = ctx.sessions.current();
    const runner = session?.runnerCell.get() ?? null;
    return {
      ready: Boolean(runner?.agentHealthCheck().ready),
      hostPid: process.pid,
      workerPid: process.pid,
      workerRunning: true,
      workerGeneration: 0,
      deviceId: session?.config.deviceId ?? null,
      busy: session ? isPiChatsBusy(session) : false,
    };
  },

  [METHOD_NAMES.INTERNAL_WORKER_HOT_SWAP_TOOLS]: async (params, ctx) => {
    const paths = (params as { paths?: unknown } | null)?.paths;
    if (!Array.isArray(paths) || !paths.every((p) => typeof p === "string")) {
      return { swapped: false, reason: "no changed paths" };
    }
    const runner = ctx.sessions.current()?.runnerCell.get() ?? null;
    if (!runner) return { swapped: false, reason: "the runtime is still starting" };
    return await runner.hotSwapTools(paths as string[]);
  },

  [METHOD_NAMES.INTERNAL_WORKER_LIST_MODELS]: async (params, ctx) => {
    const modelRuntime = await ctx.modelCatalog.ensureSubscription();
    const options = (
      Boolean(params) && typeof params === "object" ? params : {}
    ) as {
      forceRefresh?: unknown;
      discoverLocalModels?: unknown;
      providers?: unknown;
    };
    const providers = Array.isArray(options.providers)
      ? options.providers.filter(
          (provider): provider is string => typeof provider === "string",
        )
      : [];
    return await ModelCatalog.toCatalogWireWithLevels(
      await modelRuntime.getSnapshotForListing({
        forceRefresh: options.forceRefresh === true,
        discoverLocalModels: options.discoverLocalModels === true,
        providers,
      }),
    );
  },
};
