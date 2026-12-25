import crypto from "node:crypto";
import { BackendRequestError } from "@stella/contracts/backend/client";
import type { AgentStopDeviceReceipt } from "@stella/contracts/turn-plane/placement";
import {
  METHOD_NAMES,
  type RuntimeAttachmentRef,
  type RuntimeLocalAgentCancellationRequest,
  type RuntimeLocalAgentMessageRequest,
  type RuntimeLocalAgentStopRequest,
  type RuntimeLocalAgentSteerRequest,
  type RuntimeLocalAgentRequest,
  type RuntimeOneShotCancelRequest,
  type RuntimeOneShotCompletionRequest,
  type RuntimePlacementAutomationCancellationRequest,
} from "@stella/contracts/protocol";
import {
  RunnerUnavailableError,
  WorkerNotInitializedError,
} from "../errors.js";
import {
  cancelPiPlacedAgent,
  markPlacementReconciled,
  cancelPiPlacement,
  piChatsFor,
  piDeliverAgentMessage,
  piStopAgent,
  piEraseAgentThreads,
  piForgottenChats,
  piPlacementCanceled,
  piPlacedChat,
} from "../pi-chats.js";
import { requireSession, type OpenSession } from "../sessions.js";
import { droppedAttachmentsNotice, type DroppedAttachment } from "../dropped-attachments.js";
import type { WorkerRpcHandlers } from "../rpc.js";
import {
  isPlacementThreadId,
  placementRemoteThreadAgentId,
} from "@stella/contracts/placement-thread-id";
import { isPlacementLocalAgentId } from "../../../kernel/runner/execution-placement-local-ownership.js";

const piPlacedAgentKey = (agentId: string): string =>
  isPlacementLocalAgentId(agentId) || isPlacementThreadId(agentId)
    ? agentId
    : placementRemoteThreadAgentId(agentId);

const withAttachedFiles = (
  prompt: string,
  attachments: { files: readonly RuntimeAttachmentRef[]; dropped: readonly DroppedAttachment[] },
): string => {
  const paths = attachments.files.flatMap((attachment) =>
    attachment.sourcePath
      ? [
          attachment.originalPath && attachment.originalPath !== attachment.sourcePath
            ? `${JSON.stringify(attachment.sourcePath)} (a copy of ${JSON.stringify(attachment.originalPath)})`
            : JSON.stringify(attachment.sourcePath),
        ]
      : [],
  );
  const dropped = droppedAttachmentsNotice(attachments.dropped);
  return [
    prompt,
    ...(paths.length > 0 ? [`The user attached these files; they are on this computer at: ${paths.join(", ")}.`] : []),
    ...(dropped ? [dropped] : []),
  ].join("\n\n");
};

export const runsHandlers: WorkerRpcHandlers = {
  [METHOD_NAMES.INTERNAL_WORKER_RUN_AUTOMATION]: async (params, ctx) => {
    const session = requireSession(
      ctx.sessions,
      () => new RunnerUnavailableError(),
    );
    const automation = params as {
      conversationId: string;
      userPrompt: string;
      rejectIfBusy?: boolean;
      executionPlacementRunId?: string;
      userMessageEventId?: string;
      userAuthoredPrompt?: boolean;
      scheduled?: boolean;
      handoff?: boolean;
      hidden?: boolean;
      workAccount?: string;
      model?: string;
      failover?: boolean;
      brainEpoch?: number;
      attachments?: RuntimeAttachmentRef[];
      context?: unknown;
      locale?: string;
    };
    if (automation.executionPlacementRunId) {
      const placementRunId = automation.executionPlacementRunId;
      return await piPlacedChat(session, ctx.hostBus, {
        conversationId: automation.conversationId,
        userPrompt: automation.userPrompt,
        placementRunId,
        ...(automation.userMessageEventId
          ? { userMessageEventId: automation.userMessageEventId }
          : {}),
        ...(automation.attachments?.length
          ? { attachments: automation.attachments }
          : {}),
        ...(automation.context !== undefined
          ? { context: automation.context }
          : {}),
        ...(automation.scheduled ? { scheduled: true } : {}),
        ...(automation.handoff ? { handoff: true } : {}),
        ...(automation.hidden ? { hidden: true } : {}),
        ...(automation.handoff && automation.model ? { model: automation.model } : {}),
        ...(automation.failover ? { failover: true } : {}),
        ...(automation.failover && Number.isSafeInteger(automation.brainEpoch)
          ? { brainEpoch: automation.brainEpoch }
          : {}),
        ...(typeof automation.locale === "string" && automation.locale ? { locale: automation.locale } : {}),
      });
    }
    return await (await piChatsFor(session, ctx.hostBus)).automation(
      automation.conversationId,
      {
        requestId:
          automation.userMessageEventId || `automation:${crypto.randomUUID()}`,
        prompt: automation.userPrompt,
        visible: automation.userAuthoredPrompt === true,
        background: automation.userAuthoredPrompt !== true,
        ...(automation.rejectIfBusy ? { rejectIfBusy: true } : {}),
        ...(automation.workAccount ? { workAccount: automation.workAccount } : {}),
      },
    );
  },

  [METHOD_NAMES.INTERNAL_WORKER_CANCEL_PLACEMENT_AUTOMATION]: async (
    params,
    ctx,
  ) => {
    const session = requireSession(
      ctx.sessions,
      () => new RunnerUnavailableError(),
    );
    const payload = params as RuntimePlacementAutomationCancellationRequest;
    const runId =
      typeof payload.runId === "string" ? payload.runId.trim() : "";
    if (!runId) {
      throw new Error(
        "An execution-placement automation cancellation requires runId.",
      );
    }
    const reason =
      typeof payload.reason === "string" ? payload.reason : undefined;
    return { canceled: await cancelPiPlacement(session, runId, reason) };
  },

  [METHOD_NAMES.INTERNAL_WORKER_RUN_BLOCKING_AGENT]: async (params, ctx) => {
    const session = requireSession(
      ctx.sessions,
      () => new RunnerUnavailableError(),
    );
    const payload = params as RuntimeLocalAgentRequest;
    const attachments = await session.agentRuns.materializeAgentAttachments({
      conversationId: payload.conversationId,
      ...(payload.attachments ? { attachments: payload.attachments } : {}),
    });
    const requestedModel = payload.requestedModel?.trim();
    const pickedModel =
      requestedModel && requestedModel !== "default"
        ? requestedModel
        : undefined;
    const agentKey = payload.remoteThreadId
      ? piPlacedAgentKey(payload.remoteThreadId)
      : payload.threadId || payload.executionId || crypto.randomUUID();
    const runKey = payload.executionId || agentKey;
    const chats = await piChatsFor(session, ctx.hostBus);
    const canceled =
      payload.threadId || payload.executionId
        ? piPlacementCanceled(session, "agent", runKey)
        : null;
    if (canceled) {
      return {
        status: "error" as const,
        finalText: "" as const,
        error: canceled,
        threadId: agentKey,
      };
    }
    const result = await chats.runPlacedAgent(payload.conversationId, {
      agentKey,
      runKey,
      ...(payload.remoteThreadId ? { threadId: payload.remoteThreadId } : {}),
      ...(payload.lineage ? { lineage: payload.lineage } : {}),
      ...(payload.inputId ? { inputId: payload.inputId } : {}),
      ...(payload.scheduled ? { scheduled: true as const } : {}),
      ...(payload.owesStarter ? { owesStarter: true as const } : {}),
      description: payload.description,
      prompt: withAttachedFiles(payload.prompt, attachments),
      ...(pickedModel ? { model: pickedModel } : {}),
      ...(payload.earlierModel !== undefined ? { earlierModel: payload.earlierModel } : {}),
    });
    if (result.status === "ok" && result.finalText) {
      await session.runner
        .ensureInitialized()
        .then((runner) => runner.publishLinkedFiles(result.finalText, payload.conversationId))
        .catch(() => undefined);
    }
    if (result.status === "moved") {
      return { status: "ok" as const, finalText: "", threadId: result.threadId, moved: true as const };
    }
    return result.status === "ok"
      ? {
          status: "ok" as const,
          finalText: result.finalText,
          threadId: result.threadId,
          ...(result.waitingFor ? { waitingFor: result.waitingFor } : {}),
          ...(result.waitingFor && result.wakers?.length ? { wakers: result.wakers } : {}),
          ...(result.finished ? { finished: true as const } : {}),
          ...(result.starterAnswered?.length ? { starterAnswered: result.starterAnswered } : {}),
        }
      : {
          status: result.status,
          finalText: "" as const,
          error: result.error,
          threadId: result.threadId,
          ...("stopped" in result && result.stopped
            ? { stopped: true as const }
            : {}),
        };
  },

  [METHOD_NAMES.INTERNAL_WORKER_STEER_BLOCKING_AGENT]: async (params, ctx) => {
    const session = requireSession(
      ctx.sessions,
      () => new RunnerUnavailableError(),
    );
    const payload = params as RuntimeLocalAgentSteerRequest;
    const delivered = await (await piChatsFor(session, ctx.hostBus)).steerPlacedAgent({
      key: String(payload.messageId || crypto.randomUUID()),
      agentKey: piPlacedAgentKey(String(payload.agentId ?? "")),
      message: String(payload.text ?? ""),
    });
    return { delivered };
  },

  [METHOD_NAMES.INTERNAL_WORKER_DELIVER_AGENT_MESSAGE]: async (params, ctx) => {
    const session = requireSession(
      ctx.sessions,
      () => new RunnerUnavailableError(),
    );
    const payload = params as RuntimeLocalAgentMessageRequest;
    const message = {
      threadId: String(payload.threadId ?? ""),
      text: String(payload.text ?? ""),
      messageId: String(payload.messageId ?? ""),
    };
    const sender =
      payload.sender === "user" ||
      payload.sender === "starter" ||
      payload.sender === "other"
        ? payload.sender
        : undefined;
    const outcome = await piDeliverAgentMessage(session, ctx.hostBus, {
      ...message,
      ...(sender ? { sender } : {}),
      ...(payload.model ? { model: payload.model } : {}),
      ...(payload.workAccount ? { workAccount: payload.workAccount } : {}),
    });
    if (
      outcome === "not_found" &&
      !payload.ownerGeneration &&
      message.messageId.startsWith("schedule:")
    ) {
      return { outcome: await scheduleFireThroughCloud(session, message) };
    }
    return { outcome };
  },

  [METHOD_NAMES.INTERNAL_WORKER_ERASE_AGENT_THREADS]: async (params, ctx) => {
    const session = requireSession(
      ctx.sessions,
      () => new RunnerUnavailableError(),
    );
    const threadPrefix = String((params as { threadPrefix?: unknown } | null)?.threadPrefix ?? "");
    if (!threadPrefix) throw new Error("A thread prefix is required.");
    return await piEraseAgentThreads(session, ctx.hostBus, threadPrefix);
  },

  [METHOD_NAMES.INTERNAL_WORKER_TAKE_OVER_CLAUDE_SESSIONS]: async (params, ctx) => {
    requireSession(
      ctx.sessions,
      () => new RunnerUnavailableError(),
    );
    const { takeOverSignedOutClaudeSessions } = await import("../../../kernel/integrations/claude-signed-out-sessions.js");
    await takeOverSignedOutClaudeSessions(params as { configDir: string; email: string });
    return null;
  },

  [METHOD_NAMES.INTERNAL_WORKER_FORGOTTEN_CHATS]: async (_params, ctx) => {
    const session = requireSession(
      ctx.sessions,
      () => new RunnerUnavailableError(),
    );
    return await piForgottenChats(session, ctx.hostBus);
  },

  [METHOD_NAMES.INTERNAL_WORKER_STOP_LOCAL_AGENT]: async (params, ctx) => {
    const session = requireSession(
      ctx.sessions,
      () => new RunnerUnavailableError(),
    );
    const payload = params as RuntimeLocalAgentStopRequest;
    const threadId = String(payload.threadId ?? "");
    session.runnerCell.get()?.computerAgents.dropQueuedStarts(threadId);
    const commandId = typeof payload.commandId === "string" && payload.commandId ? payload.commandId : undefined;
    const stopped = await piStopAgent(session, ctx.hostBus, threadId, commandId ? `device-stop:${commandId}` : undefined);
    if (stopped === "not_found") return { outcome: "not_found" };
    const { root, local, elsewhere, missed } = stopped;
    const rootReceipt = "receipt" in root ? root.receipt : undefined;
    const receipt: AgentStopDeviceReceipt = {
      root: "miss" in root ? "missed" : rootReceipt ? rootReceipt.outcome : "stopped",
      ...(rootReceipt ? { where: rootReceipt.where, ...(rootReceipt.note ? { note: rootReceipt.note } : {}) } : {}),
      descendants: [
        ...new Map<string, AgentStopDeviceReceipt["descendants"][number]>([
          ...local.filter((id) => id !== threadId).map((id) => [id, { threadId: id, outcome: "stopped" as const }] as const),
          ...elsewhere.flatMap((result) =>
            [
              ...(result === rootReceipt ? [] : [{ threadId: result.threadId, outcome: result.outcome, where: result.where }]),
              ...(result.descendants ?? []),
            ].map((below) => [below.threadId, below] as const),
          ),
        ]).values(),
      ],
      missed: missed.filter((miss) => !("miss" in root) || miss !== root.miss),
    };
    if ("miss" in root) return { outcome: "refused", receipt };
    return { outcome: rootReceipt?.outcome === "not_running" ? "not_running" : "stopped", receipt };
  },

  [METHOD_NAMES.INTERNAL_WORKER_PLACEMENT_RECONCILED]: () => {
    markPlacementReconciled();
    return { ok: true };
  },

  [METHOD_NAMES.INTERNAL_WORKER_CANCEL_BLOCKING_AGENT]: async (params, ctx) => {
    const session = requireSession(
      ctx.sessions,
      () => new RunnerUnavailableError(),
    );
    const payload = params as RuntimeLocalAgentCancellationRequest;
    const agentId =
      typeof payload.agentId === "string" ? payload.agentId.trim() : "";
    if (!agentId) {
      throw new Error(
        "A blocking local-agent cancellation requires agentId.",
      );
    }
    const reason =
      typeof payload.reason === "string" ? payload.reason : undefined;
    const executionId =
      typeof payload.executionId === "string" ? payload.executionId.trim() : "";
    const runKey = executionId || agentId;
    return {
      canceled: await cancelPiPlacedAgent(session, {
        agentKey: piPlacedAgentKey(agentId),
        runKey,
        ...(reason ? { reason } : {}),
      }),
    };
  },

  [METHOD_NAMES.INTERNAL_WORKER_CREATE_BACKGROUND_AGENT]: async (
    params,
    ctx,
  ) => {
    const session = requireSession(
      ctx.sessions,
      () => new RunnerUnavailableError(),
    );
    const payload = params as RuntimeLocalAgentRequest;
    return await (await piChatsFor(session, ctx.hostBus)).startAgent(
      payload.conversationId,
      {
        key: payload.threadId || crypto.randomUUID(),
        ...(payload.threadId ? { threadId: payload.threadId } : {}),
        description: payload.description,
        prompt: payload.prompt,
        ...(payload.ownPlan ? { ownPlan: true as const } : {}),
        ...(payload.ownPlan && payload.topTier ? { topTier: true as const } : {}),
        ...(payload.scheduled ? { scheduled: true as const } : {}),
        ...(payload.workAccount ? { workAccount: payload.workAccount } : {}),
        ...(payload.requestedModel ? { requestedModel: payload.requestedModel } : {}),
      },
    );
  },

  [METHOD_NAMES.INTERNAL_WORKER_WEB_SEARCH]: async (params, ctx) => {
    const session = requireSession(
      ctx.sessions,
      () => new RunnerUnavailableError(),
    );
    const payload = params as {
      query: string;
      category?: string;
    };
    const runner = await session.runner.ensureInitialized();
    return await runner.webSearch(payload.query, {
      category: payload.category,
    });
  },

  [METHOD_NAMES.INTERNAL_WORKER_ONE_SHOT_COMPLETION]: async (params, ctx) => {
    const session = requireSession(
      ctx.sessions,
      () => new WorkerNotInitializedError(),
    );
    return await session.agentRuns.oneShotCompletion(
      params as RuntimeOneShotCompletionRequest,
    );
  },

  [METHOD_NAMES.INTERNAL_WORKER_ONE_SHOT_CANCEL]: async (params, ctx) => {
    const session = requireSession(
      ctx.sessions,
      () => new WorkerNotInitializedError(),
    );
    return await session.agentRuns.cancelOneShotCompletion(
      params as RuntimeOneShotCancelRequest,
    );
  },
};

const DEFINITE_REFUSALS = new Set(["BAD_REQUEST", "FORBIDDEN", "CONFLICT"]);

const scheduleFireThroughCloud = async (
  session: OpenSession,
  message: { threadId: string; text: string; messageId: string },
): Promise<"steered" | "resumed" | "queued" | "not_found" | "refused"> => {
  const runner = session.runnerCell.get();
  if (!runner?.getStellaSiteAuth()) return "not_found";
  const scheduleId = /^schedule:(.+):\d+$/u.exec(message.messageId)?.[1];
  const { isFramedAgentMessage } = await import("@stella/contracts/agent-directory");
  try {
    const delivery = await runner.agentThreads.message({
      messageId: message.messageId,
      to: message.threadId,
      text: message.text,
      from: {
        threadId:
          scheduleId && scheduleId !== message.threadId
            ? scheduleId
            : "schedule",
        label: "a schedule on another computer",
      },
      ...(isFramedAgentMessage(message.text) ? { framed: true } : {}),
    });
    return delivery.outcome === "steered" || delivery.outcome === "resumed"
      ? delivery.outcome
      : "queued";
  } catch (error) {
    if (error instanceof BackendRequestError && error.code === "NOT_FOUND") return "not_found";
    if (error instanceof BackendRequestError && DEFINITE_REFUSALS.has(error.code)) return "refused";
    console.warn(
      "[schedules] a schedule's fire for a task elsewhere got no answer from the cloud",
      message.threadId,
      error,
    );
    throw error;
  }
};
