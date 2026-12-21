import { parseSafeguardCard } from "@stella/contracts/safeguard-block";
import { releasingStub } from "../rpc-release.js";
import { AGENT_STOP_WIRE_REASON } from "@stella/contracts/agent-status";
import type { OwnerSnapshot } from "@stella/contracts/turn-plane/owner-snapshot";
import { PLACEMENT_PROTOCOL, type DeviceDestination } from "@stella/contracts/turn-plane/placement";
import {
  TURN_OWNER_GENERATION_HEADER,
  TURN_PLANE_PROTOCOL,
  type CloudTurnStartRequest,
} from "@stella/contracts/turn-plane/turn-start";
import {
  agentCompletionPromptText,
  agentLifecycleReport,
  cancelCloudAgentAttempt,
  cloudAgentAttemptState,
  CloudAgentDispatchRefused,
  dispatchCloudAgentTurn,
  steerCloudAgent,
} from "../cloud-agent-dispatch.js";
import { HEADER_CONVERSATION_ID, ORCHESTRATOR_INTERNAL_ORIGIN } from "../build-session/shared/keys.js";
import { HEADER_OWNER } from "../conversation-types.js";
import { HEADER_TURN_AUTH_KIND } from "../turn-start-request.js";
import type { OwnerEvent } from "@stella/contracts/turn-plane/owner-events";
import type {
  OwnerGateAdmission,
  OwnerGateAdmitInput,
  OwnerGateCancelInput,
  OwnerGateDispatchResult,
  OwnerGateStatusResult,
  OwnerGateSubmitInput,
} from "../owner-gate.js";
import { RpcError } from "./errors.js";
import { DispatchError, type AgentTurnDispatch, type OwnerHost } from "./registry.js";
import { startScheduledTurn } from "./scheduled-turn.js";
import { AGENT_REPORT_TARGET_PATH, parseAgentReportTarget } from "../agent-report-target.js";
import { CONVERSATION_BACKGROUND_TURNS_PATH } from "../conversation-background-turns.js";

export const DEVICE_AGENT_DISPATCH_PREFIX = "agent-thread:";

export const deviceAgentDispatchKey = (turnId: string, requeue = 0): string =>
  requeue > 0
    ? `${DEVICE_AGENT_DISPATCH_PREFIX}${turnId}:r${requeue}`
    : `${DEVICE_AGENT_DISPATCH_PREFIX}${turnId}`;

export const parseDeviceAgentDispatchKey = (
  key: string,
): { turnId: string; requeue: number } | null => {
  if (!key.startsWith(DEVICE_AGENT_DISPATCH_PREFIX)) return null;
  const match = /^([^:]+)(?::r(\d+))?$/u.exec(key.slice(DEVICE_AGENT_DISPATCH_PREFIX.length));
  if (!match) return null;
  return { turnId: match[1]!, requeue: match[2] ? Number(match[2]) : 0 };
};

type GateHostEnv = Pick<
  Cloudflare.Env,
  "BUILD_SESSIONS" | "WORLDS" | "ORCHESTRATOR_SESSIONS"
> &
  Partial<Pick<Cloudflare.Env, "CLOUD_BUILDER_PUBLIC_URL">>;

export type GateHostDependencies = {
  ownerId: () => string;
  env: GateHostEnv;
  snapshot: () => Promise<OwnerSnapshot>;
  finishDispatch: (id: string, from?: import("@stella/contracts/turn-plane/placement").DispatchState) => Promise<void>;
  runArchive: (work: () => Promise<void>) => void;
  admit: (input: OwnerGateAdmitInput) => Promise<OwnerGateAdmission>;
  release: (input: { turnId: string }) => Promise<void>;
  submit: (input: OwnerGateSubmitInput) => Promise<OwnerGateDispatchResult>;
  steerDispatch: OwnerHost["steerDeviceAgentTurn"];
  messageLocalAgent: OwnerHost["messageLocalAgent"];
  stopLocalAgent: OwnerHost["stopLocalAgent"];
  askDeviceConsent: OwnerHost["askDeviceConsent"];
  isDeviceOnline: OwnerHost["isDeviceOnline"];
  relayDeviceRequest: OwnerHost["relayDeviceRequest"];
  cancelDispatch: (input: OwnerGateCancelInput) => Promise<OwnerGateStatusResult>;
  devices: () => Promise<{ devices: DeviceDestination[] }>;
  waitForDeviceSettle?: (deviceId: string, maxWaitMs: number) => Promise<void>;
  homeChanged: (ownerGeneration: string, revision: number) => Promise<void>;
  changeMemoryPolicy: OwnerHost["changeMemoryPolicy"];
  applyOwnerEvents: (events: OwnerEvent[]) => Promise<void>;
  purgeOwner: OwnerHost["purgeOwner"];
  log: (level: "info" | "error", event: string, fields: Record<string, unknown>) => void;
};

const startOrchestratorTurn = async (
  deps: GateHostDependencies,
  target: { conversationId: string; ownerGeneration: string },
  body: CloudTurnStartRequest,
): Promise<Response> =>
  await deps.env.ORCHESTRATOR_SESSIONS.getByName(target.conversationId).fetch(
    `${ORCHESTRATOR_INTERNAL_ORIGIN}/turn`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [HEADER_OWNER]: deps.ownerId(),
        [HEADER_TURN_AUTH_KIND]: "service",
        [HEADER_CONVERSATION_ID]: target.conversationId,
        [TURN_OWNER_GENERATION_HEADER]: target.ownerGeneration,
      },
      body: JSON.stringify(body),
    },
  );

export const createGateHost = (deps: GateHostDependencies): OwnerHost => ({
  snapshot: deps.snapshot,
  finishDispatch: deps.finishDispatch,
  runArchive: deps.runArchive,
  purgeOwner: deps.purgeOwner,

  deviceDestinations: async () => (await deps.devices()).devices,
  ...(deps.waitForDeviceSettle ? { waitForDeviceSettle: deps.waitForDeviceSettle } : {}),

  isDeviceOnline: deps.isDeviceOnline,
  relayDeviceRequest: (input) => deps.relayDeviceRequest(input),

  async dispatchDeviceAgentTurn(input) {
    const result = await deps.submit({
      request: {
        protocol: PLACEMENT_PROTOCOL,
        idempotencyKey: deviceAgentDispatchKey(input.turnId, input.requeue ?? 0),
        kind: "agent",
        ingress: input.requestingDeviceId ? "desktop" : "cloud",
        subject: "computer",
        targetMode: "device",
        targetDeviceId: input.targetDeviceId,
        ...(input.requestingDeviceId ? { requestingDeviceId: input.requestingDeviceId } : {}),
        conversationId: input.conversationId,
        threadId: input.threadId,
        requiredCapabilities: ["agent"],
        payload: {
          schemaVersion: 1,
          prompt: input.prompt,
          conversationId: input.conversationId,
          clientMsgId: input.turnId,
          description: input.description,
          threadId: input.threadId,
          ...(input.model ? { model: input.model } : {}),
          lineage: input.lineage,
          ...(input.attachments?.length
            ? { attachments: [...input.attachments] }
            : {}),
          ...(input.scheduled ? { scheduled: true } : {}),
          ...(input.owesStarter ? { owesStarter: true } : {}),
        },
      },
      expectedGeneration: input.ownerGeneration,
    });
    if (!result.ok) {
      throw new DispatchError(result.error.message, result.error.retryable);
    }
    const dispatch = result.response.dispatch;
    if (dispatch.state === "blocked" || dispatch.state === "failed") {
      throw new DispatchError(
        dispatch.errorMessage ?? "The device could not take the work. It may be offline or busy.",
        false,
        dispatch.errorCode,
      );
    }
    return { dispatchId: dispatch.dispatchId };
  },

  steerDeviceAgentTurn: (input) => deps.steerDispatch(input),

  messageLocalAgent: (input) => deps.messageLocalAgent(input),

  stopLocalAgent: (input) => deps.stopLocalAgent(input),

  askDeviceConsent: (input) => deps.askDeviceConsent(input),

  async steerAgentTurn(input) {
    const steered = await steerCloudAgent({
      env: deps.env,
      conversationId: input.conversationId,
      ownerId: deps.ownerId(),
      ownerGeneration: input.ownerGeneration,
      threadId: input.threadId,
      messageId: input.messageId.slice(0, 256),
      text: input.text,
      ...(input.expected ? { expected: input.expected } : {}),
    });
    if (!steered.accepted && steered.reason === "busy") {
      throw new RpcError(
        "CONFLICT",
        `${input.threadId} is starting up or just finishing in its container. Send the message again in a moment.`,
        { retryable: true, reason: "thread_busy" },
      );
    }
    return steered.accepted
      ? { attemptGeneration: steered.attemptGeneration, awaitsAdmission: steered.via === "container" }
      : null;
  },

  async controlHarnessAgent(input) {
    return {
      outcome: await releasingStub(
        deps.env.ORCHESTRATOR_SESSIONS.getByName(input.conversationId),
      ).controlPiHarnessAgent({
        ownerId: deps.ownerId(),
        ownerGeneration: input.ownerGeneration,
        threadId: input.threadId,
        commandId: input.commandId,
        kind: input.kind,
        ...(input.text !== undefined ? { text: input.text } : {}),
      }),
    };
  },

  async cancelDeviceAgentTurn(input) {
    const result = await deps.cancelDispatch({
      dispatchId: input.dispatchId,
      cancelRequestId: input.cancelRequestId,
      reason: input.reason,
    });
    if (!result.ok && result.error.code !== "not_found") {
      throw new RpcError(
        result.error.retryable ? "UNAVAILABLE" : "CONFLICT",
        result.error.message,
      );
    }
  },

  async deliverAgentCompletion(input) {
    const text = agentCompletionPromptText(input);
    const response = await startOrchestratorTurn(deps, input, {
      protocol: TURN_PLANE_PROTOCOL,
      clientMsgId: input.clientMsgId,
      prompt: text,
      lane: "wake",
      source: "agent-thread",
      hiddenMessage: true,
      agentThreadControl: {
        lifecycleReport: agentLifecycleReport(input),
        threadId: input.threadId,
        attemptGeneration: input.attemptGeneration,
        threadUpdatedAt: input.threadUpdatedAt,
        status: input.status,
      },
    });
    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as { error?: { code?: unknown } } | null;
      if (body?.error?.code === "idempotency_conflict") return;
      throw new Error(`Agent completion wake was refused (${response.status}).`);
    }
    await response.body?.cancel().catch(() => undefined);
  },

  async agentReportTarget(input) {
    const response = await deps.env.ORCHESTRATOR_SESSIONS.getByName(input.conversationId).fetch(
      `${ORCHESTRATOR_INTERNAL_ORIGIN}${AGENT_REPORT_TARGET_PATH}`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [HEADER_OWNER]: deps.ownerId(),
          [HEADER_TURN_AUTH_KIND]: "service",
          [HEADER_CONVERSATION_ID]: input.conversationId,
          [TURN_OWNER_GENERATION_HEADER]: input.ownerGeneration,
        },
        body: "{}",
      },
    );
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`The conversation did not say where its brain runs (${response.status}).`);
    }
    return parseAgentReportTarget(await response.json().catch(() => null));
  },

  async appendConversationNote(input) {
    const response = await deps.env.ORCHESTRATOR_SESSIONS.getByName(input.conversationId).fetch(
      `${ORCHESTRATOR_INTERNAL_ORIGIN}/journal`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [HEADER_OWNER]: deps.ownerId(),
          [HEADER_TURN_AUTH_KIND]: "service",
          [HEADER_CONVERSATION_ID]: input.conversationId,
        },
        body: JSON.stringify({
          deviceId: "stella-cloud",
          expectedOwnerGeneration: input.ownerGeneration,
          localTurnId: input.noteId,
          source: "note",
          records: [
            {
              kind: "message",
              role: "user",
              hidden: true,
              payloadJson: JSON.stringify({ role: "user", content: [{ type: "text", text: input.text }], timestamp: Date.now() }),
            },
          ],
        }),
      },
    );
    if (response.ok || response.status === 404 || response.status === 410) {
      await response.body?.cancel().catch(() => undefined);
      return "taken";
    }
    const body = (await response.json().catch(() => null)) as { code?: unknown; message?: unknown } | null;
    if (body?.code === "idempotency_conflict" || body?.code === "owner_generation_stale") return "taken";
    if (body?.code === "turn_in_progress") return "busy";
    throw new RpcError(
      "UNAVAILABLE",
      `The conversation did not take the note (${response.status}${typeof body?.code === "string" ? ` ${body.code}` : ""}).`,
      { retryable: true },
    );
  },

  async conversationBackgroundTurns(input) {
    const response = await deps.env.ORCHESTRATOR_SESSIONS.getByName(input.conversationId).fetch(
      `${ORCHESTRATOR_INTERNAL_ORIGIN}${CONVERSATION_BACKGROUND_TURNS_PATH}`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [HEADER_OWNER]: deps.ownerId(),
          [HEADER_TURN_AUTH_KIND]: "service",
          [HEADER_CONVERSATION_ID]: input.conversationId,
          [TURN_OWNER_GENERATION_HEADER]: input.ownerGeneration,
        },
        body: JSON.stringify({ since: input.since, until: input.until, clientMsgIds: input.clientMsgIds ?? [] }),
      },
    );
    if (response.status === 404 || response.status === 410) {
      await response.body?.cancel().catch(() => undefined);
      return { background: 0, posted: 0, running: 0 };
    }
    const body = (await response.json().catch(() => null)) as { background?: unknown; posted?: unknown; running?: unknown } | null;
    if (!response.ok || typeof body?.background !== "number" || typeof body.posted !== "number") {
      throw new RpcError("UNAVAILABLE", `The conversation did not say what it held (${response.status}).`, { retryable: true });
    }
    return { background: body.background, posted: body.posted, running: typeof body.running === "number" ? body.running : 0 };
  },

  async startAgentMessageTurn(input) {
    const response = await startOrchestratorTurn(deps, input, {
      protocol: TURN_PLANE_PROTOCOL,
      clientMsgId: input.clientMsgId,
      prompt: input.prompt,
      lane: "wake",
      source: "agent-thread",
      hiddenMessage: true,
      ...(input.userTurn ? { userTurn: true } : {}),
      ...(input.execution ? { execution: input.execution } : {}),
    });
    if (response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return;
    }
    const body = (await response.json().catch(() => null)) as {
      error?: { message?: unknown; retryable?: unknown };
    } | null;
    const retryable = body?.error?.retryable === true || response.status >= 500;
    throw new RpcError(
      retryable ? "UNAVAILABLE" : "CONFLICT",
      typeof body?.error?.message === "string"
        ? `That Stella session did not take the message: ${body.error.message}`
        : `That Stella session did not take the message (${response.status}).`,
      retryable ? { retryable: true } : undefined,
    );
  },

  async dispatchAgentTurn(input: AgentTurnDispatch): Promise<void> {
    try {
      await dispatchCloudAgentTurn({
        dependencies: {
          env: deps.env,
          ownerGateAdmit: async (admit) =>
            await deps.admit({
              ...(admit.piPreflight ? { piPreflight: true } : {}),
              lane: "agent",
              turnId: admit.turnId,
              conversationId: admit.conversationId,
              expectedGeneration: admit.expectedGeneration,
            }),
          releaseOwnerGate: async ({ turnId }) => await deps.release({ turnId }),
          deliverOwnerEvents: async (events) => await deps.applyOwnerEvents([...events]),
        },
        caller: {
          ownerId: deps.ownerId(),
          ownerGeneration: input.ownerGeneration,
          conversationId: input.conversationId,
          ...(input.lineage.startedBy
            ? { parentThreadId: input.lineage.startedBy.threadId, parentLabel: input.lineage.startedBy.label }
            : {}),
          agentDepth: input.lineage.depth - 1,
        },
        attempt: {
          threadId: input.threadId,
          attemptGeneration: input.attemptGeneration,
          turnId: input.turnId,
          clientMsgId: input.clientMsgId,
          description: input.description,
          prompt: input.prompt,
          execution: input.execution,
          source: input.originDeviceId ? "desktop" : "agent-thread",
          ...(input.originDeviceId ? { originDeviceId: input.originDeviceId } : {}),
          ...(input.originConversationId
            ? { originConversationId: input.originConversationId }
            : {}),
          ...(input.workspace ? { workspace: input.workspace } : {}),
          ...(input.scheduled ? { scheduled: true as const } : {}),
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new DispatchError(message, !(error instanceof CloudAgentDispatchRefused));
    }
  },

  async settleCloudAgentLog(input) {
    const response = await deps.env.BUILD_SESSIONS.getByName(input.threadId).fetch("https://build-session/agent-log/settle", {
      method: "POST",
    });
    const body = (await response.json().catch(() => null)) as { pending?: unknown } | null;
    if (!response.ok || typeof body?.pending !== "number") throw new Error(`Agent log settle failed (${response.status}).`);
    return { pending: body.pending };
  },

  async cancelAgentTurn(input) {
    return await cancelCloudAgentAttempt({
      env: deps.env,
      conversationId: input.conversationId,
      threadId: input.threadId,
      ownerId: deps.ownerId(),
      ownerGeneration: input.ownerGeneration,
      turnId: input.turnId,
      attemptGeneration: input.attemptGeneration,
      cancelRequestId: input.cancelRequestId,
      reason: AGENT_STOP_WIRE_REASON,
    });
  },

  async agentAttemptState(input) {
    return await cloudAgentAttemptState({
      env: deps.env,
      conversationId: input.conversationId,
      harness: input.harness,
      execution: input.execution,
      probe: {
        ownerId: deps.ownerId(),
        ownerGeneration: input.ownerGeneration,
        threadId: input.threadId,
        ...(input.turnId ? { turnId: input.turnId } : {}),
        attemptGeneration: input.attemptGeneration,
      },
    });
  },

  async resolveSafeguard(input) {
    const response = await deps.env.ORCHESTRATOR_SESSIONS.getByName(input.conversationId).fetch(
      "https://orchestrator-session/safeguard",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ownerId: deps.ownerId(),
          ownerGeneration: input.ownerGeneration,
          action: input.action,
          requestId: input.requestId,
        }),
      },
    );
    const body = (await response.json().catch(() => null)) as {
      card?: unknown;
      ranInCloud?: unknown;
      message?: unknown;
    } | null;
    const card = parseSafeguardCard(body?.card);
    if (!response.ok || !card) {
      throw new RpcError(
        response.status >= 500 ? "UNAVAILABLE" : "CONFLICT",
        typeof body?.message === "string" ? body.message : "That didn't go through. Try again.",
        response.status >= 500 ? { retryable: true } : undefined,
      );
    }
    return { card, ranInCloud: body?.ranInCloud === true };
  },

  async postConversationCard(input) {
    try {
      const response = await deps.env.ORCHESTRATOR_SESSIONS.getByName(input.conversationId).fetch(
        "https://orchestrator-session/cards",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            ownerId: deps.ownerId(),
            ownerGeneration: input.ownerGeneration,
            sourceTurnId: input.sourceTurnId,
            card: input.card,
            ...(input.onlyFirst ? { onlyFirst: true } : {}),
          }),
        },
      );
      if (!response.ok) {
        deps.log("error", "conversation_card_refused", {
          conversationId: input.conversationId,
          status: response.status,
        });
      }
      return response.ok;
    } catch (error) {
      deps.log("error", "conversation_card_failed", {
        conversationId: input.conversationId,
        message: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  },

  homeChanged: deps.homeChanged,

  changeMemoryPolicy: deps.changeMemoryPolicy,

  startScheduledTurn: async (input) => await startScheduledTurn(deps, input),
});
