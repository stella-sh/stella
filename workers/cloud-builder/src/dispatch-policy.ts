import {
  DEVICE_PRESENCE_PROTOCOL_VERSION,
  TERMINAL_DISPATCH_STATES,
  type DispatchError,
  type DispatchErrorCode,
  type DispatchPayload,
  type DispatchState,
  type DispatchSubmitRequest,
  EXECUTION_CAPABILITIES,
  type ExecutionCapability,
  type ExecutionIngress,
  type ExecutionKind,
  type ExecutionSubject,
  type ExecutionTargetMode,
  PLACEMENT_PROTOCOL,
  DISPATCH_PAYLOAD_MAX_BYTES,
} from "@stella/contracts/turn-plane/placement";
import { parseCloudTurnContext } from "@stella/contracts/turn-plane/turn-start";
import type { TopTierPlan } from "@stella/contracts/always-on";
import type { MachineLoad } from "@stella/contracts/machine-load";
import type { CloudExecutionSelection } from "@stella/contracts/agent-engine";
import { isComputerOnlyExecution, parseCloudExecutionSelection } from "./turn-start-request.js";

export const CLOUD_PROVIDED_CAPABILITIES: readonly ExecutionCapability[] = [
  "chat",
  "agent",
  "attachments",
];

export const MAX_DEVICE_ID_CHARS = 256;
export const MAX_IDEMPOTENCY_KEY_CHARS = 128;
export const MAX_CONVERSATION_ID_CHARS = 256;
export const MAX_REQUIRED_CAPABILITIES = 8;
export const MAX_OFFERS_PER_DISPATCH = 8;
export const MAX_DISPATCH_PAYLOAD_BYTES = DISPATCH_PAYLOAD_MAX_BYTES;
export const MAX_DISPATCH_PROMPT_CHARS = 8_000;
export const MAX_DISPATCH_DESCRIPTION_CHARS = 1_000;
export const MAX_DISPATCH_ATTACHMENTS = 4;
export const MAX_DISPATCH_MODEL_CHARS = 200;

export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;

export type DispatchPolicyDecision =
  | { kind: "commit"; placement: "computer" | "cloud"; reason: string }
  | {
      kind: "offer";
      onNoEligibleComputer: "cloud" | "blocked";
      reason: string;
    }
  | { kind: "blocked"; reason: string };

export const decideDispatchPlacement = (args: {
  ingress: ExecutionIngress;
  subject: ExecutionSubject;
  targetMode?: ExecutionTargetMode;
}): DispatchPolicyDecision => {
  if (args.targetMode === "cloud") {
    return { kind: "commit", placement: "cloud", reason: "explicit-cloud" };
  }
  if (args.targetMode === "device") {
    return {
      kind: "offer",
      onNoEligibleComputer: args.subject === "computer" ? "blocked" : "cloud",
      reason: "explicit-device",
    };
  }
  if (args.subject === "cloud") {
    return { kind: "commit", placement: "cloud", reason: "hosted-subject" };
  }
  if (args.ingress === "desktop") {
    return { kind: "commit", placement: "computer", reason: "desktop-ingress" };
  }
  if (args.ingress === "mobile") {
    return {
      kind: "offer",
      onNoEligibleComputer: "cloud",
      reason:
        args.subject === "computer"
          ? "paired-computer-preferred-for-computer-work"
          : "paired-computer-preferred",
    };
  }
  if (args.subject === "computer") {
    return { kind: "blocked", reason: "computer-unavailable-for-ingress" };
  }
  return {
    kind: "commit",
    placement: "cloud",
    reason: `${args.ingress}-ingress`,
  };
};

export const isOwnScheduledWork = (
  row: { ingress: string; requesting_device_id: string | null },
  deviceId: string | null | undefined,
): boolean =>
  row.ingress === "schedule" &&
  Boolean(deviceId) &&
  row.requesting_device_id === deviceId;

export const isOwnSend = (
  row: { ingress: string; requesting_device_id: string | null },
  deviceId: string | null | undefined,
): boolean =>
  row.ingress === "desktop" &&
  Boolean(deviceId) &&
  row.requesting_device_id === deviceId;

export const FAILOVER_REASON_PREFIX = "holder-failover:";
export const HANDED_BACK_REASON = `${FAILOVER_REASON_PREFIX}handed-back`;

export const failsOverToDevices = (row: {
  kind: string;
  subject: string;
  requested_target_mode: string | null;
  requested_executor_device_id: string | null;
  on_no_eligible_computer: string;
}): boolean =>
  row.kind === "chat" &&
  row.subject !== "computer" &&
  row.requested_target_mode === "device" &&
  Boolean(row.requested_executor_device_id) &&
  row.on_no_eligible_computer === "cloud";

export const runsExecutionOn = (
  presence: Pick<DevicePresenceState, "capabilities" | "antigravityModels">,
  execution: CloudExecutionSelection | undefined,
): boolean => {
  if (!execution) return true;
  if (execution.engine === "anthropic") return presence.capabilities.includes("claude-code");
  if (execution.engine === "chatgpt") return presence.capabilities.includes("chatgpt");
  if (execution.engine === "provider" && execution.provider === "antigravity") {
    if (!presence.capabilities.includes("antigravity")) return false;
    const models = presence.antigravityModels ?? [];
    return models.length === 0 || models.some((model) => model === execution.model || model.startsWith(`${execution.model}-`));
  }
  return true;
};

export const ingressMayClaimComputerSubject = (
  ingress: ExecutionIngress,
): boolean => ingress === "desktop" || ingress === "mobile";

export type DevicePresenceState = {
  deviceId: string;
  presenceSessionId: string;
  connectionId: string;
  connected: boolean;
  ready: boolean;
  capabilities: ExecutionCapability[];
  antigravityModels?: string[];
  topTierPlans?: TopTierPlan[];
  machine?: MachineLoad;
  protocolVersion: number;
  lastSeenAt: number;
  droppedAt?: number;
  restartingUntil?: number;
};

export type DeviceRegistration = {
  deviceId: string;
  publicKey: string;
  remoteExecutionEnabled: boolean;
  label?: string;
};

export const hasCapabilities = (
  advertised: readonly ExecutionCapability[],
  required: readonly ExecutionCapability[],
): boolean => required.every((capability) => advertised.includes(capability));

export const isEligibleDevice = (args: {
  presence: DevicePresenceState | undefined;
  device: DeviceRegistration | undefined;
  kind: ExecutionKind;
  requiredCapabilities: readonly ExecutionCapability[];
  now: number;
  staleAfterMs: number;
  ownWork?: boolean;
}): boolean => {
  const { presence, device } = args;
  if (!presence || !device) return false;
  if (!device.remoteExecutionEnabled && !args.ownWork) return false;
  if (!presence.connected || !presence.ready) return false;
  if (presence.protocolVersion !== DEVICE_PRESENCE_PROTOCOL_VERSION) {
    return false;
  }
  if (presence.lastSeenAt + args.staleAfterMs <= args.now) return false;
  if (!hasCapabilities(presence.capabilities, args.requiredCapabilities)) {
    return false;
  }
  return true;
};

export const cloudUnsupportedCapabilities = (
  required: readonly ExecutionCapability[],
): ExecutionCapability[] =>
  required.filter(
    (capability) => !CLOUD_PROVIDED_CAPABILITIES.includes(capability),
  );

export const isTerminalDispatchState = (state: DispatchState): boolean =>
  TERMINAL_DISPATCH_STATES.includes(state);

const ENDED: readonly DispatchState[] = ["completed", "failed", "canceled"];

export const DISPATCH_TRANSITIONS: Readonly<
  Record<DispatchState, readonly DispatchState[]>
> = {
  offering: ["computer_claimed", "cloud_committed", "blocked", "canceled"],
  computer_claimed: [
    "offering",
    "computer_accepted",
    "computer_running",
    "cancel_pending",
    "cloud_committed",
    "blocked",
    "canceled",
  ],
  computer_accepted: [
    "offering",
    "computer_running",
    "cancel_pending",
    "reconciliation_required",
    ...ENDED,
  ],
  computer_running: ["offering", "cancel_pending", "reconciliation_required", ...ENDED],
  cloud_committed: [
    "cloud_running",
    "cancel_pending",
    "reconciliation_required",
    ...ENDED,
  ],
  cloud_running: ["cancel_pending", ...ENDED],
  cancel_pending: ["reconciliation_required", ...ENDED],
  reconciliation_required: [
    "offering",
    "computer_accepted",
    "computer_running",
    "cloud_running",
    "cancel_pending",
    ...ENDED,
  ],
  blocked: [],
  completed: [],
  failed: [],
  canceled: [],
};

export const DISPATCH_STATES = Object.keys(
  DISPATCH_TRANSITIONS,
) as DispatchState[];

export const isDispatchTransition = (
  from: DispatchState,
  to: DispatchState,
): boolean => from === to || DISPATCH_TRANSITIONS[from].includes(to);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const INGRESSES: readonly ExecutionIngress[] = [
  "desktop",
  "mobile",
  "browser",
  "cloud",
  "schedule",
];
const SUBJECTS: readonly ExecutionSubject[] = ["portable", "computer", "cloud"];
const TARGET_MODES: readonly ExecutionTargetMode[] = [
  "automatic",
  "cloud",
  "device",
];

const bounded = (value: unknown, max: number): string => {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed.length > 0 && trimmed.length <= max ? trimmed : "";
};

export type ParsedDispatchPayload =
  | { ok: true; payload: DispatchPayload }
  | { ok: false; message: string };

export const parseDispatchPayload = (
  value: unknown,
  kind: ExecutionKind,
): ParsedDispatchPayload => {
  const fail = (message: string): ParsedDispatchPayload => ({
    ok: false,
    message,
  });
  if (!isRecord(value)) return fail("payload must be an object.");
  if (value.schemaVersion !== 1)
    return fail("payload.schemaVersion must be 1.");
  const prompt = typeof value.prompt === "string" ? value.prompt.trim() : "";
  if (prompt.length > MAX_DISPATCH_PROMPT_CHARS) {
    return fail(
      `payload.prompt must be at most ${MAX_DISPATCH_PROMPT_CHARS} characters.`,
    );
  }
  const conversationId = bounded(
    value.conversationId,
    MAX_CONVERSATION_ID_CHARS,
  );
  if (!conversationId) return fail("payload.conversationId is required.");
  const clientMsgId = bounded(value.clientMsgId, MAX_IDEMPOTENCY_KEY_CHARS);
  if (!clientMsgId) return fail("payload.clientMsgId is required.");
  const payload: DispatchPayload = {
    schemaVersion: 1,
    prompt,
    conversationId,
    clientMsgId,
  };
  if (value.userMessageEventId !== undefined) {
    const eventId = bounded(value.userMessageEventId, 256);
    if (!eventId) return fail("payload.userMessageEventId is malformed.");
    payload.userMessageEventId = eventId;
  }
  if (value.locale !== undefined && value.locale !== null) {
    const locale = bounded(value.locale, 64);
    if (!locale) return fail("payload.locale is malformed.");
    payload.locale = locale;
  }
  if (value.attachments !== undefined && value.attachments !== null) {
    if (
      !Array.isArray(value.attachments) ||
      value.attachments.length > MAX_DISPATCH_ATTACHMENTS
    ) {
      return fail(
        `payload.attachments must be at most ${MAX_DISPATCH_ATTACHMENTS} drive paths.`,
      );
    }
    const attachments: string[] = [];
    for (const entry of value.attachments) {
      const path = bounded(entry, 1024);
      if (!path) return fail("payload.attachments must be drive paths.");
      attachments.push(path);
    }
    if (attachments.length > 0) payload.attachments = attachments;
  }
  if (value.context !== undefined && value.context !== null) {
    const context = parseCloudTurnContext(value.context);
    if (!context || kind !== "chat") return fail("payload.context is malformed.");
    if (context.text || context.display) payload.context = context;
  }
  if (
    !prompt &&
    !(kind === "chat" && (payload.context?.text || payload.attachments?.length))
  ) {
    return fail(
      `payload.prompt must be 1-${MAX_DISPATCH_PROMPT_CHARS} characters.`,
    );
  }
  if (value.execution !== undefined && value.execution !== null && !isComputerOnlyExecution(value.execution)) {
    const execution = parseCloudExecutionSelection(value.execution);
    if (!execution) return fail("payload.execution is malformed.");
    payload.execution = execution;
  }
  if (kind === "agent") {
    const description =
      typeof value.description === "string" ? value.description.trim() : "";
    if (!description || description.length > MAX_DISPATCH_DESCRIPTION_CHARS) {
      return fail(
        `payload.description must be 1-${MAX_DISPATCH_DESCRIPTION_CHARS} characters for an agent dispatch.`,
      );
    }
    payload.description = description;
  } else if (value.description !== undefined) {
    const description = bounded(
      value.description,
      MAX_DISPATCH_DESCRIPTION_CHARS,
    );
    if (!description) return fail("payload.description is malformed.");
    payload.description = description;
  }
  if (value.handoff !== undefined) {
    if (value.handoff !== true || kind !== "chat") {
      return fail("payload.handoff must be true on a chat dispatch.");
    }
    payload.handoff = true;
  }
  if (value.hidden !== undefined) {
    if (value.hidden !== true || kind !== "chat") {
      return fail("payload.hidden must be true on a chat dispatch.");
    }
    payload.hidden = true;
  }
  if (value.model !== undefined) {
    const model = bounded(value.model, MAX_DISPATCH_MODEL_CHARS);
    if (!model || !payload.handoff) {
      return fail("payload.model names the model a chat hand-off moves onto.");
    }
    payload.model = model;
  }
  if (value.scheduledAgent !== undefined) {
    const agent = isRecord(value.scheduledAgent) ? value.scheduledAgent : null;
    const description = bounded(agent?.description, MAX_DISPATCH_DESCRIPTION_CHARS);
    if (!description || kind !== "chat") {
      return fail("payload.scheduledAgent must name the agent on a chat dispatch.");
    }
    const model = agent?.model === undefined ? undefined : bounded(agent.model, MAX_DISPATCH_MODEL_CHARS);
    if (agent?.model !== undefined && !model) return fail("payload.scheduledAgent.model is malformed.");
    payload.scheduledAgent = {
      description,
      ...(agent?.ownPlan === true ? { ownPlan: true as const } : {}),
      ...(agent?.ownPlan === true && agent.topTier === true ? { topTier: true as const } : {}),
      ...(agent?.noReport === true ? { noReport: true as const } : {}),
      ...(agent?.agentType === "messages" ? { agentType: "messages" as const } : {}),
      ...(model ? { model } : {}),
    };
    if (agent?.agentType !== undefined && agent.agentType !== "messages") {
      return fail("payload.scheduledAgent.agentType is not an agent this dispatch can start.");
    }
  }
  return { ok: true, payload };
};

export type ParsedDispatchSubmitRequest =
  | { ok: true; request: DispatchSubmitRequest }
  | { ok: false; message: string };

export const parseDispatchSubmitRequest = (
  value: unknown,
): ParsedDispatchSubmitRequest => {
  const fail = (message: string): ParsedDispatchSubmitRequest => ({
    ok: false,
    message,
  });
  if (!isRecord(value)) return fail("A JSON object is required.");
  if (value.protocol !== PLACEMENT_PROTOCOL) {
    return fail(`protocol must be ${PLACEMENT_PROTOCOL}.`);
  }
  const idempotencyKey =
    typeof value.idempotencyKey === "string" ? value.idempotencyKey.trim() : "";
  if (!IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
    return fail("idempotencyKey must be 8-128 URL-safe characters.");
  }
  const kind = value.kind;
  if (kind !== "chat" && kind !== "agent") {
    return fail("kind must be chat or agent.");
  }
  if (!INGRESSES.includes(value.ingress as ExecutionIngress)) {
    return fail("ingress is not recognized.");
  }
  const ingress = value.ingress as ExecutionIngress;
  if (!SUBJECTS.includes(value.subject as ExecutionSubject)) {
    return fail("subject must be portable, computer, or cloud.");
  }
  const subject = value.subject as ExecutionSubject;
  if (!ingressMayClaimComputerSubject(ingress) && subject !== "cloud") {
    return fail(`${ingress} ingress cannot claim a local execution subject.`);
  }
  let targetMode: ExecutionTargetMode | undefined;
  if (value.targetMode !== undefined) {
    if (!TARGET_MODES.includes(value.targetMode as ExecutionTargetMode)) {
      return fail("targetMode must be automatic, cloud, or device.");
    }
    targetMode = value.targetMode as ExecutionTargetMode;
  }
  const targetDeviceId =
    value.targetDeviceId === undefined
      ? ""
      : bounded(value.targetDeviceId, MAX_DEVICE_ID_CHARS);
  if (value.targetDeviceId !== undefined && !targetDeviceId) {
    return fail("targetDeviceId is malformed.");
  }
  if (((targetMode ?? "automatic") === "device") !== Boolean(targetDeviceId)) {
    return fail("A device execution target requires exactly one device id.");
  }
  const conversationId = bounded(
    value.conversationId,
    MAX_CONVERSATION_ID_CHARS,
  );
  if (!conversationId) return fail("conversationId is required.");
  const requiredCapabilitiesRaw =
    value.requiredCapabilities === undefined ? [] : value.requiredCapabilities;
  if (
    !Array.isArray(requiredCapabilitiesRaw) ||
    requiredCapabilitiesRaw.length > MAX_REQUIRED_CAPABILITIES ||
    requiredCapabilitiesRaw.some(
      (capability) =>
        !EXECUTION_CAPABILITIES.includes(capability as ExecutionCapability),
    )
  ) {
    return fail("requiredCapabilities contains an unsupported requirement.");
  }
  const requiredCapabilities = [
    ...new Set<ExecutionCapability>([
      kind,
      ...(requiredCapabilitiesRaw as ExecutionCapability[]),
    ]),
  ];
  const payload = parseDispatchPayload(value.payload, kind);
  if (!payload.ok) return fail(payload.message);
  if (payload.payload.conversationId !== conversationId) {
    return fail("payload.conversationId does not match the dispatch.");
  }
  if (payload.payload.scheduledAgent && ingress !== "schedule") {
    return fail("payload.scheduledAgent is for a schedule's dispatch.");
  }
  const request: DispatchSubmitRequest = {
    protocol: PLACEMENT_PROTOCOL,
    idempotencyKey,
    kind,
    ingress,
    subject,
    conversationId,
    requiredCapabilities,
    payload: payload.payload,
  };
  if (targetMode !== undefined) request.targetMode = targetMode;
  if (targetDeviceId) request.targetDeviceId = targetDeviceId;
  if (value.requestingDeviceId !== undefined) {
    const requestingDeviceId = bounded(
      value.requestingDeviceId,
      MAX_DEVICE_ID_CHARS,
    );
    if (!requestingDeviceId) return fail("requestingDeviceId is malformed.");
    request.requestingDeviceId = requestingDeviceId;
  }
  if (value.parentTurnId !== undefined) {
    const parentTurnId = bounded(value.parentTurnId, 256);
    if (!parentTurnId) return fail("parentTurnId is malformed.");
    request.parentTurnId = parentTurnId;
  }
  if (value.threadId !== undefined) {
    const threadId = bounded(value.threadId, 256);
    if (!threadId) return fail("threadId is malformed.");
    request.threadId = threadId;
  }
  return { ok: true, request };
};

export const DISPATCH_ERROR_STATUS: Record<DispatchErrorCode, number> = {
  unauthorized: 401,
  forbidden: 403,
  bad_request: 400,
  conflict: 409,
  not_found: 404,
  owner_purged: 410,
  generation_stale: 403,
  capability_unavailable: 409,
  sign_in_required: 403,
  subscription_required: 403,
  owner_suspended: 403,
  internal: 503,
};

export const dispatchError = (
  code: DispatchErrorCode,
  message: string,
  retryable: boolean,
  retryAfterMs?: number,
): DispatchError => ({
  error: {
    code,
    message,
    retryable,
    ...(retryAfterMs !== undefined
      ? { retryAfterMs: Math.max(0, Math.ceil(retryAfterMs)) }
      : {}),
  },
});

export const dispatchErrorResponse = (
  code: DispatchErrorCode,
  message: string,
  retryable: boolean,
  retryAfterMs?: number,
): Response =>
  Response.json(dispatchError(code, message, retryable, retryAfterMs), {
    status: DISPATCH_ERROR_STATUS[code],
    headers: {
      "cache-control": "no-store",
      ...(retryAfterMs !== undefined
        ? { "retry-after": String(Math.max(1, Math.ceil(retryAfterMs / 1000))) }
        : {}),
    },
  });

