import { supportsClaudeFastMode } from "@stella/contracts/claude-usage-limit";
import { isAccountProviderId, isComputerOnlyProviderId } from "@stella/contracts/backend/providers";
import { normalizeReasoningEffortLevel } from "@stella/contracts/reasoning-effort";
import { MAX_AGENT_DEPTH } from "@stella/contracts/agent-depth";
import { storedAgentStatusOf } from "@stella/contracts/agent-status";
import type { CloudExecutionSelection } from "@stella/contracts/agent-engine";
import {
  isOrchestratorCliThreadId,
  parseCloudOrchestratorCliTurnSpec,
} from "@stella/contracts/cloud-orchestrator-cli";
import { isManagedModelAudience } from "@stella/contracts/gateway/capability";
import {
  ALWAYS_ON_REFLECTION_START,
  CLIENT_MSG_ID_PATTERN,
  PI_AGENT_THREAD_ID_PATTERN,
  TURN_ATTACHMENTS_MAX,
  TURN_PLANE_PROTOCOL,
  TURN_PROMPT_MAX_CHARS,
  TURN_TITLE_MAX_CHARS,
  parseCloudTurnContext,
  type CloudAgentThreadControl,
  type CloudAgentTurnSource,
  type CloudAgentTurnStartRequest,
  type CloudTurnLane,
  type CloudTurnSource,
  type CloudTurnStartError,
  type CloudTurnStartErrorCode,
  type CloudTurnStartRequest,
  isAgentWorkspaceSize,
} from "@stella/contracts/turn-plane/turn-start";
import { AGENT_MESSAGE_FRAMED_MAX_CHARS } from "./agent-messaging.js";
import { SCHEDULE_MODEL_MAX_CHARS } from "@stella/contracts/schedule-model";

export const HEADER_TURN_AUTH_KIND = "x-stella-turn-auth";
export type TurnAuthKind = "user" | "service";

const MAX_EXECUTION_FIELD_LENGTH = 2048;
const MAX_ATTACHMENT_PATH_CHARS = 1024;
const MAX_THREAD_ID_CHARS = 256;
const LOCALE_PATTERN = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;

const LANES: readonly CloudTurnLane[] = ["chat", "wake", "schedule"];
const SOURCES: readonly CloudTurnSource[] = [
  "desktop",
  "web",
  "mobile",
  "schedule",
  "agent-thread",
  "placement",
  "probe",
  "slack",
];
const CLIENT_SOURCES: readonly CloudTurnSource[] = ["desktop", "web", "mobile"];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const parseCloudExecutionSelection = (
  value: unknown,
): CloudExecutionSelection | null => {
  if (!isRecord(value)) return null;
  const bounded = (candidate: unknown): candidate is string =>
    typeof candidate === "string" &&
    candidate.trim().length > 0 &&
    candidate.length <= MAX_EXECUTION_FIELD_LENGTH;
  if (!bounded(value.model) || !bounded(value.reasoningEffort)) return null;
  if (value.fastMode !== undefined && typeof value.fastMode !== "boolean") return null;
  const pair = `${String(value.engine)}/${String(value.provider)}`;
  if (
    pair !== "stella/stella" &&
    pair !== "anthropic/anthropic" &&
    pair !== "chatgpt/chatgpt" &&
    !(value.engine === "provider" && isAccountProviderId(value.provider))
  ) {
    return null;
  }
  return {
    engine: value.engine,
    provider: value.provider,
    model: value.model,
    ...(value.fastMode && (value.engine === "chatgpt" || (value.engine === "anthropic" && supportsClaudeFastMode(value.model))) ? { fastMode: true } : {}),
    reasoningEffort:
      value.reasoningEffort === "none"
        ? "none"
        : normalizeReasoningEffortLevel(value.reasoningEffort),
  } as CloudExecutionSelection;
};

export const isComputerOnlyExecution = (value: unknown): boolean =>
  isRecord(value) && value.engine === "provider" && isComputerOnlyProviderId(value.provider);

export const parseAgentThreadControl = (
  value: unknown,
): CloudAgentThreadControl | null => {
  if (!isRecord(value)) return null;
  const threadId =
    typeof value.threadId === "string" ? value.threadId.trim() : "";
  const status = storedAgentStatusOf(value.status);
  if (
    !status ||
    !threadId ||
    threadId.length > MAX_THREAD_ID_CHARS ||
    !Number.isSafeInteger(value.attemptGeneration) ||
    (value.attemptGeneration as number) < 1 ||
    !Number.isSafeInteger(value.threadUpdatedAt) ||
    (value.threadUpdatedAt as number) < 0
  ) {
    return null;
  }
  if (
    value.lifecycleReport !== undefined &&
    typeof value.lifecycleReport !== "string"
  )
    return null;
  return {
    ...(typeof value.lifecycleReport === "string"
      ? { lifecycleReport: value.lifecycleReport }
      : {}),
    threadId,
    attemptGeneration: value.attemptGeneration as number,
    threadUpdatedAt: value.threadUpdatedAt as number,
    status,
  };
};

export type ParsedTurnStartRequest =
  | { ok: true; request: CloudTurnStartRequest }
  | { ok: false; message: string };

export const parseCloudTurnStartRequest = (
  value: unknown,
): ParsedTurnStartRequest => {
  const fail = (message: string): ParsedTurnStartRequest => ({
    ok: false,
    message,
  });
  if (!isRecord(value)) return fail("A JSON object is required.");
  if (value.protocol !== TURN_PLANE_PROTOCOL) {
    return fail(`protocol must be ${TURN_PLANE_PROTOCOL}.`);
  }
  const clientMsgId =
    typeof value.clientMsgId === "string" ? value.clientMsgId : "";
  if (!CLIENT_MSG_ID_PATTERN.test(clientMsgId)) {
    return fail("clientMsgId is required (8-64 URL-safe characters).");
  }
  const prompt = typeof value.prompt === "string" ? value.prompt : "";
  if (!prompt.trim()) return fail("prompt is required.");
  const request: CloudTurnStartRequest = {
    protocol: TURN_PLANE_PROTOCOL,
    clientMsgId,
    prompt,
  };
  if (value.originUserMessageId !== undefined) {
    if (
      typeof value.originUserMessageId !== "string" ||
      !CLIENT_MSG_ID_PATTERN.test(value.originUserMessageId)
    )
      return fail("originUserMessageId is malformed.");
    request.originUserMessageId = value.originUserMessageId;
  }
  if (value.execution !== undefined && !isComputerOnlyExecution(value.execution)) {
    const execution = parseCloudExecutionSelection(value.execution);
    if (!execution) return fail("execution is malformed.");
    request.execution = execution;
  }
  if (value.locale !== undefined) {
    const locale = typeof value.locale === "string" ? value.locale.trim() : "";
    if (!LOCALE_PATTERN.test(locale)) return fail("locale is malformed.");
    request.locale = locale;
  }
  if (value.attachments !== undefined) {
    if (!Array.isArray(value.attachments)) {
      return fail("attachments must be an array of drive paths.");
    }
    if (value.attachments.length > TURN_ATTACHMENTS_MAX) {
      return fail(
        `attachments must have at most ${TURN_ATTACHMENTS_MAX} entries.`,
      );
    }
    const attachments: string[] = [];
    for (const entry of value.attachments) {
      const path = typeof entry === "string" ? entry.trim() : "";
      if (!path || path.length > MAX_ATTACHMENT_PATH_CHARS) {
        return fail("attachments must be non-empty drive paths.");
      }
      attachments.push(path);
    }
    request.attachments = attachments;
  }
  if (value.context !== undefined) {
    const context = parseCloudTurnContext(value.context);
    if (!context) return fail("context is malformed.");
    if (context.text || context.display) request.context = context;
  }
  if (value.lane !== undefined) {
    if (!LANES.includes(value.lane as CloudTurnLane)) {
      return fail("lane must be chat, wake, or schedule.");
    }
    request.lane = value.lane as CloudTurnLane;
  }
  if (value.source !== undefined) {
    if (!SOURCES.includes(value.source as CloudTurnSource)) {
      return fail("source is not recognized.");
    }
    request.source = value.source as CloudTurnSource;
  }
  if (value.title !== undefined) {
    const title = typeof value.title === "string" ? value.title.trim() : null;
    if (title === null || title.length > TURN_TITLE_MAX_CHARS) {
      return fail(
        `title must be a string of at most ${TURN_TITLE_MAX_CHARS} characters.`,
      );
    }
    if (title) request.title = title;
  }
  if (value.hiddenMessage !== undefined) {
    if (typeof value.hiddenMessage !== "boolean") {
      return fail("hiddenMessage must be a boolean.");
    }
    request.hiddenMessage = value.hiddenMessage;
  }
  if (value.agentThreadControl !== undefined) {
    const control = parseAgentThreadControl(value.agentThreadControl);
    if (!control) return fail("agentThreadControl is malformed.");
    request.agentThreadControl = control;
  }
  if (value.agentRuntime !== undefined) {
    if (value.agentRuntime !== "pi") return fail("agentRuntime must be pi.");
    request.agentRuntime = value.agentRuntime;
  }
  if (value.piAgent !== undefined) {
    const agent = value.piAgent as Record<string, unknown> | null;
    if (agent && typeof agent === "object" && agent.originDeviceId !== undefined) {
      return fail("Update Stella on this computer to start agents in the cloud.");
    }
    if (
      !agent ||
      typeof agent !== "object" ||
      agent.op !== "start" ||
      typeof agent.threadId !== "string" ||
      !PI_AGENT_THREAD_ID_PATTERN.test(agent.threadId) ||
      (agent.description !== undefined &&
        (typeof agent.description !== "string" || agent.description.length > 1_000)) ||
      (agent.ownPlan !== undefined && agent.ownPlan !== true) ||
      (agent.noReport !== undefined && agent.noReport !== true) ||
      (agent.agentType !== undefined && agent.agentType !== "messages") ||
      (agent.model !== undefined && (typeof agent.model !== "string" || !agent.model.trim() || agent.model.length > SCHEDULE_MODEL_MAX_CHARS)) ||
      (agent.reservation !== undefined && !isPiAgentReservation(agent.reservation))
    ) {
      return fail("piAgent is malformed.");
    }
    request.piAgent = {
      op: "start",
      threadId: agent.threadId,
      ...(typeof agent.description === "string" && agent.description.trim()
        ? { description: agent.description.trim() }
        : {}),
      ...(agent.ownPlan === true ? { ownPlan: true as const } : {}),
      ...(agent.noReport === true ? { noReport: true as const } : {}),
      ...(agent.agentType === "messages" ? { agentType: "messages" as const } : {}),
      ...(typeof agent.model === "string" ? { model: agent.model } : {}),
      ...(isPiAgentReservation(agent.reservation)
        ? {
            reservation: {
              kind: agent.reservation.kind,
              jobId: agent.reservation.jobId,
              epoch: agent.reservation.epoch,
            },
          }
        : {}),
    };
  }
  const agentWake =
    request.lane === "wake" && request.source === "agent-thread";
  const promptMax = !agentWake
    ? TURN_PROMPT_MAX_CHARS
    : request.agentThreadControl
      ? Number.POSITIVE_INFINITY
      : AGENT_MESSAGE_FRAMED_MAX_CHARS;
  if (prompt.length > promptMax) {
    return fail(`prompt must be at most ${promptMax} characters.`);
  }
  return { ok: true, request };
};

const isPiAgentReservation = (
  value: unknown,
): value is NonNullable<NonNullable<CloudTurnStartRequest["piAgent"]>["reservation"]> => {
  if (!value || typeof value !== "object") return false;
  const reservation = value as Record<string, unknown>;
  return (
    reservation.kind === ALWAYS_ON_REFLECTION_START &&
    typeof reservation.jobId === "string" &&
    reservation.jobId.length > 0 &&
    reservation.jobId.length <= 200 &&
    typeof reservation.epoch === "number" &&
    Number.isSafeInteger(reservation.epoch) &&
    reservation.epoch >= 0
  );
};

export const serviceOnlyTurnFields = (
  request: CloudTurnStartRequest,
): string[] => {
  const fields: string[] = [];
  if (request.lane !== undefined && request.lane !== "chat") {
    fields.push("lane");
  }
  if (
    request.source !== undefined &&
    !CLIENT_SOURCES.includes(request.source)
  ) {
    fields.push("source");
  }
  if (request.hiddenMessage !== undefined) fields.push("hiddenMessage");
  if (request.agentThreadControl !== undefined) {
    fields.push("agentThreadControl");
  }
  if (request.piAgent !== undefined) fields.push("piAgent");
  return fields;
};

export const conversationTitleFor = (
  request: Pick<CloudTurnStartRequest, "title" | "prompt">,
): string => {
  const explicit = request.title?.trim() ?? "";
  if (explicit) return explicit.slice(0, TURN_TITLE_MAX_CHARS);
  const collapsed = request.prompt.replace(/\s+/g, " ").trim();
  return collapsed.length > 80 ? `${collapsed.slice(0, 77)}…` : collapsed;
};

export const TURN_START_ERROR_STATUS: Record<CloudTurnStartErrorCode, number> =
  {
    unauthorized: 401,
    forbidden: 403,
    owner_mismatch: 403,
    generation_stale: 403,
    bad_request: 400,
    conversation_locked: 423,
    idempotency_conflict: 409,
    owner_purged: 410,
    sign_in_required: 403,
    subscription_required: 403,
    usage_limit: 402,
    billing_unavailable: 503,
    owner_suspended: 403,
    execution_unavailable: 409,
    internal: 503,
  };

export const turnStartErrorResponse = (
  code: CloudTurnStartErrorCode,
  message: string,
  retryable: boolean,
  retryAfterMs?: number,
): Response => {
  const body: CloudTurnStartError = {
    error: {
      code,
      message,
      retryable,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    },
  };
  return Response.json(body, {
    status: TURN_START_ERROR_STATUS[code],
    headers: {
      "cache-control": "no-store",
      ...(retryAfterMs !== undefined
        ? { "retry-after": String(Math.max(1, Math.ceil(retryAfterMs / 1000))) }
        : {}),
    },
  });
};


const AGENT_SOURCES: readonly CloudAgentTurnSource[] = [
  "desktop",
  "placement",
  "agent-thread",
  "orchestrator",
];

const MAX_DESCRIPTION_CHARS = 2_000;
const MAX_AGENT_PROMPT_CHARS = 1024 * 1024;

export type ParsedAgentTurnStartRequest =
  | { ok: true; request: CloudAgentTurnStartRequest }
  | { ok: false; message: string };

export const parseCloudAgentTurnStartRequest = (
  value: unknown,
): ParsedAgentTurnStartRequest => {
  const fail = (message: string): ParsedAgentTurnStartRequest => ({
    ok: false,
    message,
  });
  if (!isRecord(value)) return fail("A JSON object is required.");
  if (value.protocol !== TURN_PLANE_PROTOCOL) {
    return fail(`protocol must be ${TURN_PLANE_PROTOCOL}.`);
  }
  if (value.kind !== "agent") return fail('kind must be "agent".');
  const bounded = (candidate: unknown, max = 512): string =>
    typeof candidate === "string" &&
    candidate.trim().length > 0 &&
    candidate.length <= max
      ? candidate.trim()
      : "";
  const ownerId = bounded(value.ownerId);
  const ownerGeneration = bounded(value.ownerGeneration);
  const conversationId = bounded(value.conversationId);
  const threadId = bounded(value.threadId, MAX_THREAD_ID_CHARS);
  if (!ownerId) return fail("ownerId is required.");
  if (!ownerGeneration) return fail("ownerGeneration is required.");
  if (!conversationId) return fail("conversationId is required.");
  if (!threadId) return fail("threadId is required.");
  if (value.agentRole !== undefined && value.agentRole !== "orchestrator") {
    return fail('agentRole must be "orchestrator" when present.');
  }
  const orchestratorRole = value.agentRole === "orchestrator";
  if (orchestratorRole) {
    if (value.agentDepth !== 0) {
      return fail("An orchestrator turn has agentDepth 0.");
    }
  } else if (
    !Number.isSafeInteger(value.agentDepth) ||
    (value.agentDepth as number) < 1 ||
    (value.agentDepth as number) > MAX_AGENT_DEPTH
  ) {
    return fail(`agentDepth must be 1 to ${MAX_AGENT_DEPTH}.`);
  }
  if (
    !Number.isSafeInteger(value.attemptGeneration) ||
    (value.attemptGeneration as number) < 1
  ) {
    return fail("attemptGeneration must be a positive integer.");
  }
  const prompt = typeof value.prompt === "string" ? value.prompt : "";
  if (!prompt.trim()) return fail("prompt is required.");
  if (prompt.length > MAX_AGENT_PROMPT_CHARS) {
    return fail("prompt is too large.");
  }
  const description =
    typeof value.description === "string" ? value.description.trim() : "";
  if (!description || description.length > MAX_DESCRIPTION_CHARS) {
    return fail(
      `description is required and must be at most ${MAX_DESCRIPTION_CHARS} characters.`,
    );
  }
  const execution = parseCloudExecutionSelection(value.execution);
  if (!execution) return fail("execution is malformed.");
  if (!isManagedModelAudience(value.audience)) {
    return fail("audience is not a managed model audience.");
  }
  if (
    typeof value.budgetMicroCents !== "number" ||
    !Number.isFinite(value.budgetMicroCents)
  ) {
    return fail("budgetMicroCents must be a finite number.");
  }
  if (!AGENT_SOURCES.includes(value.source as CloudAgentTurnSource)) {
    return fail("source is not recognized.");
  }
  const request: CloudAgentTurnStartRequest = {
    protocol: TURN_PLANE_PROTOCOL,
    kind: "agent",
    ownerId,
    ownerGeneration,
    conversationId,
    threadId,
    agentDepth: value.agentDepth as number,
    attemptGeneration: value.attemptGeneration as number,
    prompt,
    description,
    execution,
    audience: value.audience as string,
    budgetMicroCents: value.budgetMicroCents,
    source: value.source as CloudAgentTurnSource,
  };
  if (value.turnId !== undefined) {
    const turnId = bounded(value.turnId);
    if (!turnId) return fail("turnId is malformed.");
    request.turnId = turnId;
  }
  if (value.clientMsgId !== undefined) {
    const clientMsgId = bounded(value.clientMsgId);
    if (!clientMsgId) return fail("clientMsgId is malformed.");
    request.clientMsgId = clientMsgId;
  }
  if (value.parentTurnId !== undefined) {
    const parentTurnId = bounded(value.parentTurnId);
    if (!parentTurnId) return fail("parentTurnId is malformed.");
    request.parentTurnId = parentTurnId;
  }
  if (value.parentThreadId !== undefined) {
    const parentThreadId = bounded(value.parentThreadId, MAX_THREAD_ID_CHARS);
    if (!parentThreadId) return fail("parentThreadId is malformed.");
    request.parentThreadId = parentThreadId;
  }
  if ((request.agentDepth > 1) !== (request.parentThreadId !== undefined)) {
    return fail(
      "parentThreadId must be absent at depth 1 and present below it.",
    );
  }
  if (value.originDeviceId !== undefined) {
    const originDeviceId = bounded(value.originDeviceId);
    if (!originDeviceId) return fail("originDeviceId is malformed.");
    request.originDeviceId = originDeviceId;
  }
  if (value.originConversationId !== undefined) {
    const originConversationId = bounded(value.originConversationId);
    if (!originConversationId)
      return fail("originConversationId is malformed.");
    request.originConversationId = originConversationId;
  }
  if (value.workspace !== undefined) {
    if (!isAgentWorkspaceSize(value.workspace)) return fail("workspace is malformed.");
    request.workspace = value.workspace;
  }
  if (value.scheduled !== undefined) {
    if (value.scheduled !== true) return fail("scheduled is malformed.");
    request.scheduled = true;
  }
  if (!orchestratorRole) {
    if (request.source === "orchestrator") {
      return fail('source "orchestrator" requires agentRole "orchestrator".');
    }
    if (value.orchestratorCli !== undefined) {
      return fail('orchestratorCli requires agentRole "orchestrator".');
    }
    return { ok: true, request };
  }
  const orchestratorCli = parseCloudOrchestratorCliTurnSpec(
    value.orchestratorCli,
  );
  if (!orchestratorCli) return fail("orchestratorCli is malformed.");
  if (
    request.source !== "orchestrator" ||
    request.execution.engine !== "anthropic" ||
    request.turnId === undefined ||
    !/^[A-Za-z0-9._~-]{1,128}$/u.test(request.turnId) ||
    request.parentThreadId !== undefined ||
    request.parentTurnId !== undefined ||
    !isOrchestratorCliThreadId(request.conversationId, request.threadId)
  ) {
    return fail("An orchestrator turn has a malformed identity.");
  }
  request.agentRole = "orchestrator";
  request.orchestratorCli = orchestratorCli;
  return { ok: true, request };
};
