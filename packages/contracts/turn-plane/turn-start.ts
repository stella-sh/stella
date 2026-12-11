import type { CloudExecutionSelection } from "../agent-engine.js";
import type { CloudOrchestratorCliTurnSpec } from "../cloud-orchestrator-cli.js";

export const TURN_PLANE_PROTOCOL = 1 as const;

export const TURN_START_PATH_PREFIX = "/conversations" as const;
export const turnStartPath = (conversationId: string): string =>
  `${TURN_START_PATH_PREFIX}/${encodeURIComponent(conversationId)}/turns`;

export const TURN_OWNER_ID_HEADER = "x-stella-owner-id" as const;
export const TURN_OWNER_GENERATION_HEADER =
  "x-stella-owner-generation" as const;

export type CloudTurnLane = "chat" | "wake" | "schedule";

export type CloudTurnSource =
  | "desktop"
  | "web"
  | "mobile"
  | "schedule"
  | "agent-thread"
  | "placement"
  | "probe"
  | "slack";

export const CLIENT_MSG_ID_PATTERN = /^[A-Za-z0-9._:-]{8,64}$/;
export const CONVERSATION_ID_PATTERN = /^[A-Za-z0-9._-]{8,128}$/;
export const TURN_PROMPT_MAX_CHARS = 8_000;
export const TURN_ATTACHMENTS_MAX = 4;
export const TURN_TITLE_MAX_CHARS = 120;
export const TURN_CONTEXT_TEXT_MAX_CHARS = 400_000;
export const TURN_CONTEXT_DISPLAY_MAX_CHARS = 64_000;

export type CloudTurnContext = {
  text?: string;
  display?: Record<string, unknown>;
};

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

export const parseCloudTurnContext = (value: unknown): CloudTurnContext | null => {
  if (!isPlainRecord(value)) return null;
  const context: CloudTurnContext = {};
  if (value.text !== undefined) {
    if (typeof value.text !== "string" || value.text.length > TURN_CONTEXT_TEXT_MAX_CHARS) return null;
    if (value.text.trim()) context.text = value.text;
  }
  if (value.display !== undefined) {
    if (!isPlainRecord(value.display)) return null;
    if (JSON.stringify(value.display).length > TURN_CONTEXT_DISPLAY_MAX_CHARS) return null;
    if (Object.keys(value.display).length > 0) context.display = value.display;
  }
  return context;
};

export type CloudAgentThreadControl = {
  lifecycleReport?: string;
  threadId: string;
  attemptGeneration: number;
  threadUpdatedAt: number;
  status: import("../agent-status.js").StoredAgentStatus;
};

export type CloudAgentRuntime = "pi";

export type CloudPiAgentRequest = {
  op: "start";
  threadId: string;
  description?: string;
  /** A built-in upkeep task: admitted only when the turn runs on the user's own Claude or ChatGPT plan. */
  ownPlan?: true;
};

export const PI_AGENT_THREAD_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

export type CloudTurnStartRequest = {
  protocol: typeof TURN_PLANE_PROTOCOL;
  clientMsgId: string;
  originUserMessageId?: string;
  prompt: string;
  execution?: CloudExecutionSelection;
  locale?: string;
  attachments?: string[];
  context?: CloudTurnContext;
  lane?: CloudTurnLane;
  source?: CloudTurnSource;
  title?: string;
  hiddenMessage?: boolean;
  agentThreadControl?: CloudAgentThreadControl;
  agentRuntime?: CloudAgentRuntime;
  piAgent?: CloudPiAgentRequest;
};

export type CloudTurnStartResponse = {
  protocol: typeof TURN_PLANE_PROTOCOL;
  conversationId: string;
  turnId: string;
  accepted: true;
  replayed: boolean;
  createdConversation: boolean;
};

export type CloudTurnStartErrorCode =
  | "unauthorized"
  | "forbidden"
  | "owner_mismatch"
  | "bad_request"
  | "conversation_locked"
  | "idempotency_conflict"
  | "owner_purged"
  | "generation_stale"
  | "execution_unavailable"
  | "sign_in_required"
  | "subscription_required"
  | "usage_limit"
  | "billing_unavailable"
  | "owner_suspended"
  | "internal";

export type CloudTurnStartError = {
  error: {
    code: CloudTurnStartErrorCode;
    message: string;
    retryable: boolean;
    retryAfterMs?: number;
  };
};

export type CloudAgentTurnSource =
  | "desktop"
  | "placement"
  | "agent-thread"
  | "orchestrator";

/**
 * The container sizes `spawn_agent` offers a cloud agent (omitted: the standard 1 vCPU / 4 GiB / 20 GB one).
 * "large" is 2 vCPU / 8 GiB / 20 GB; "xl" is 4 vCPU / 12 GiB / 20 GB, Cloudflare's largest container.
 */
export const AGENT_WORKSPACE_CHOICES = ["large", "xl"] as const;

export type AgentWorkspaceChoice = (typeof AGENT_WORKSPACE_CHOICES)[number];

/**
 * A cloud agent's container size as requests carry it and agents keep it. "large" is the older disk-only size
 * (1 vCPU / 4 GiB / 20 GB, the standard size since 2026-12) that earlier clients send and earlier agents were started with, and it keeps that
 * meaning; the `spawn_agent` choice "large" travels as "large-v2".
 */
export const AGENT_WORKSPACE_SIZES = ["large", "large-v2", "xl"] as const;

export type AgentWorkspaceSize = (typeof AGENT_WORKSPACE_SIZES)[number];

export const isAgentWorkspaceSize = (value: unknown): value is AgentWorkspaceSize =>
  value === "large" || value === "large-v2" || value === "xl";

export const agentWorkspaceSize = (choice: AgentWorkspaceChoice): AgentWorkspaceSize =>
  choice === "large" ? "large-v2" : choice;

export type CloudAgentTurnStartRequest = {
  protocol: typeof TURN_PLANE_PROTOCOL;
  kind: "agent";
  ownerId: string;
  ownerGeneration: string;
  conversationId: string;
  threadId: string;
  agentDepth: number;
  parentThreadId?: string;
  attemptGeneration: number;
  turnId?: string;
  prompt: string;
  description: string;
  execution: CloudExecutionSelection;
  audience: string;
  budgetMicroCents: number;
  source: CloudAgentTurnSource;
  clientMsgId?: string;
  parentTurnId?: string;
  originDeviceId?: string;
  originConversationId?: string;
  workspace?: AgentWorkspaceSize;
  agentRole?: "orchestrator";
  orchestratorCli?: CloudOrchestratorCliTurnSpec;
};

export type CloudAgentTurnStartResponse = {
  protocol: typeof TURN_PLANE_PROTOCOL;
  threadId: string;
  turnId: string;
  attemptGeneration: number;
  accepted: true;
  replayed: boolean;
};
