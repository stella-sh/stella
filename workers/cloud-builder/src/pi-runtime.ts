import { Effect } from "effect";
import { serveAgentMemoryRequest } from "./build-session/agent-memory.js";
import { publishCloudFiles } from "./publish-cloud-files.js";
import { JsonPieces, markTakesJsonPieces } from "@stella/provider-http/json-pieces.ts";
import { Buffer } from "node:buffer";
import { cloudHarnessSettings, type RequestSizes } from "./cloud-harness-settings.js";
import { cloudPiModels } from "./pi-models.js";
import { PLAN_CATALOG, normalizeBillingPlan } from "@stella/contracts/billing-plans";
import { isUncappedAccount } from "@stella/contracts/uncapped-accounts";
import { retryAfterDeploy } from "./agent-failure-diagnostic.js";
import { defaultAgentExecution } from "./cloud-spawn-model.js";
import { supportsClaudeFastMode } from "@stella/contracts/claude-usage-limit";
import { isScheduleGoneText } from "@stella/contracts/agent-waiting";
import { parseAgentReportId } from "@stella/contracts/backend/agent-reports";
import { workingToolName } from "@stella/contracts/working-status";
import { CLOUD_DRIVE_VIEW_MISSING_ERROR } from "@stella/contracts/cloud-tool-home";
import { withOriginalImageRefs } from "@stella/contracts/conversation-image-ref";
import { withPictureRoom } from "./takeover-pictures.js";
import { parseHandoffTokens } from "@stella/contracts/context-handoff";
import { BACKGROUND_CONTEXT, withAbortSignal, withoutAbortSignal } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/chord/context";
import type { Api, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { normalizeReasoningEffortLevel } from "@stella/contracts/reasoning-effort";
import { parseReminderCard, reminderAssistantMessage } from "@stella/contracts/reminders";
import { parseWelcomeCard, welcomeAssistantMessage, welcomeMarkOf } from "@stella/contracts/welcome-message";
import { parseViewCard, viewRestoreAssistantMessage } from "@stella/contracts/view-card";
import {
  isOpusModel,
  isSafeguardBlock,
  parseSafeguardCard,
  safeguardModelLabel,
  type SafeguardBlockInfo,
  type SafeguardCard,
} from "@stella/contracts/safeguard-block";
import { clearContext, entriesOfJournalSpan, removeFromContext } from "@stella/agent/stella/safeguard";
import {
  AgentDoc,
  AssistantEntry,
  defineExtension,
  hook,
  ToolTask,
  type EntryId,
  LiveDoc,
  ProviderDoc,
  type Conversation,
  type ConversationId,
  type EntryRecord,
  type Harness,
  type SettledSubmissionRecord,
} from "@earendil-works/pi-durable";
import { CURRENT_SQLITE_SCHEMA_VERSION } from "@earendil-works/pi-durable/storage/sqlite";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { projectPiDetails, stagePiDetails } from "./pi-tool-details.js";
import { piDatabase, piStorage } from "./pi-sqlite.js";
import { dropPiTableSnapshot, keepPiTableSnapshots, snapshotPiTablesBeforeUpgrade, stepBackPiTables } from "./pi-table-snapshot.js";
import {
  appendedEntries,
  onConversationChange,
  resultEntryFor,
  toolCallArguments,
  watchConversationEvents,
  type ConversationEvents,
} from "@stella/agent/stella/conversation-events";
import {
  offersAgentTools,
  openStellaHarness,
  orchestratorAgent,
  stellaModelRef,
  type OpenStellaHarness,
} from "@stella/agent/harness";
import { CLAUDE_CODE_SESSION_KEY } from "./orchestrator/constants.js";
import { CHATGPT_PROVIDER_ID, chatGptModel, chatGptProvider } from "@stella/agent/provider/chatgpt";
import {
  CLAUDE_CODE_PROVIDER_ID,
  createClaudeCodeEngine,
  type ClaudeCodeEngine,
  type ClaudeCodeSessionRecord,
  type ClaudeCodeTransport,
} from "@stella/agent/engine/claude-code";
import { accountByokProvider, listedAccountProviderModel } from "@stella/agent/provider/account-byok";
import { effectiveContextModels } from "@stella/agent/provider/effective-context";
import {
  STELLA_PROVIDER_ID,
  parseStellaModelId,
  stellaModelId,
  stellaProvider,
  type StellaGatewayAccess,
  type StellaModelSpec,
  type StellaRequestRoute,
} from "@stella/agent/provider/stella";
import { StellaAgentDoc } from "@stella/agent/stella/agent-doc";
import { type ArrivingChats, nextMessageExtension } from "./next-message.js";
import { conversationHistoryQuery } from "@stella/agent/stella/own-history";
import {
  AGENT_MOVE_CLOUD,
  deviceRefusal,
  deviceStanding,
  moveEnds,
  movedAgentBrief,
  offlineMoveRefusal,
  switchedBrainBrief,
  type AgentMove,
  type StellaExecutionHost,
} from "@stella/agent/stella/execution";
import { agentLogSync, importAgentLog, type AgentLogTransport } from "@stella/agent/stella/agent-log-sync";
import { agentMoveModel } from "@stella/agent/stella/agent-move-model";
import { sha256Hex } from "./hash.js";
import { AGENT_LOG_CLOUD_HOLDER, type AgentLogCalls } from "@stella/contracts/backend/agent-logs";
import type { AgentLineage } from "@stella/contracts/agent-depth";
import type { AgentThreadCalls } from "@stella/contracts/backend/agent-threads";
import type { RpcResponse } from "@stella/contracts/backend/protocol";
import { findDeviceDestination } from "@stella/contracts/turn-plane/placement";
import type { PiBrainHost } from "@stella/contracts/turn-plane/pi-brain";
import {
  agentCallReporters,
  agentRunOutcome,
  StellaAgentsDoc,
  type AgentNote,
  type AgentOrigin,
  type AgentReport,
  type AgentRun,
  type AgentDirectoryHost,
  type AgentRunEnd,
  type AgentSubtreeStop,
  type RemoteAgentHost,
  type StellaAgentsHost,
} from "@stella/agent/stella/agents";
import type {
  AgentDirectoryAgentRow,
  AgentDirectorySessionRow,
  AgentMessageSender,
} from "@stella/contracts/agent-directory";
import type { AgentMessageDelivery, AgentMoveResult, AgentStopResult } from "@stella/contracts/backend/agent-threads";
import {
  STELLA_HARNESS_TOOL_NAMES,
  type StellaToolHost,
  type StellaToolCall,
  type StellaToolOutcome,
  type StellaToolSpec,
} from "@stella/agent/stella/host-tools";
import type { StellaContextSources, StellaMemory } from "@stella/agent/stella/context";
import {
  alignJournalContext,
  checkpointToPublish,
  importJournal,
  adoptJournalCheckpoint,
  journalImportAfter,
  JournalSyncDoc,
  noteCheckpointPublished,
  omitErasedMessages,
  recordEngineCompaction,
  type JournalMessage,
  type JournalStart,
} from "@stella/agent/stella/journal-sync";
import { capCatchUp, fitForHandover } from "@stella/agent/stella/handover";
import type { JournalCheckpointFirstKept } from "@stella/contracts/journal-checkpoint";
import { isStandInSummary } from "@stella/contracts/erased-summary";
export { journalSeqOf } from "@stella/agent/stella/journal-sync";
import { sameBaseModel } from "@stella/agent/engine/selection";
import { fastModeModel, splitFastMode, splitPlanSpeed, type AgentModelReasoningEffort, type CloudExecutionSelection } from "@stella/contracts/agent-engine";
import type { AgentActivityEntry } from "@stella/contracts/conversation-agent-activity";
import { deviceModelRefusal, type ExecutionContextSnapshot } from "@stella/contracts/execution-context";
import type { AccountStanding } from "@stella/contracts/account-standing";
import {
  mergePiEntries,
  piEntriesForClients,
  piEventsForClients,
  type PiChatEvent,
  type PiEntry,
} from "@stella/contracts/pi-chat";
import { gatewayRelayBaseUrl } from "@stella/contracts/gateway/api";
import type { ManagedModelAudience } from "@stella/contracts/gateway/capability";
import { toolRequiresExplicitApproval } from "@stella/runtime/kernel/tools/code-tool.js";
import { isAgentToolSuspendedError } from "@stella/runtime/kernel/agent-core/suspension.js";
import type { CloudBrowserResumeReceipt, CloudBrowserSuspension } from "@stella/contracts/cloud-browser";
import { mintTurnCapability } from "./capability-signer.js";
import {
  cancelGatewayHandoff,
  createCloudBrowserClient,
  gatewayBrowserTransport,
  type CloudBrowserAuthority,
  type CloudBrowserClient,
} from "./cloud-browser.js";
import type { CloudCodeSourceAgentTool } from "./cloud-code-tool.js";
import {
  fetchWithManagedCancellation,
  type ModelGatewayControl,
} from "./managed-request-cancellation.js";
import { bundledPrompt } from "./prompts/bundled.js";
import type {
  SerializedAgentToolResult,
} from "@stella/executor-cloud/attached-tool-protocol";
import { generalAgentWorldGuidance } from "@stella/executor-cloud/general-agent-prompt";
import { extractDriveLinkPaths, extractLocalFileLinkPaths } from "@stella/contracts/local-file-links";
import { TURN_BROKER_HEADERS } from "@stella/contracts/turn-credential-broker";
import {
  serveTurnDriveRequest,
  serveTurnSearchRequest,
  serveTurnUserAskRequest,
} from "./build-session/turn-broker.js";
import { serveNativeApiRequest } from "./native-api-route.js";
import { serveAgentActivityRequest } from "./build-session/agent-activity.js";
import { serveAgentBrowserRequest } from "./build-session/agent-browser.js";
import { serveAgentCodeConnectRequest } from "./build-session/agent-connect.js";
import { serveAgentViewRequest } from "./build-session/agent-view.js";
import { CODE_AGENT_TOOLS, codeAgentToolBridge } from "@stella/contracts/worker-code-mode";
import { backgroundWorkName, type AgentBackgroundWork } from "@stella/executor-cloud/code-wake-protocol";
import { REQUEST_SECURE_INPUT_TOOL, STELLA_FIRST_TOOLS } from "@stella/contracts/stella-first";
import { userAskCardKey } from "@stella/contracts/user-ask";
import { prepareAskUser } from "@stella/runtime/kernel/tools/defs/ask-user-def.js";
import {
  ATTACHED_CODE_TOOL_NAME,
  type PiAgentToolResponse,
  type PiRemoteToolSpec,
} from "@stella/executor-cloud/attached-tool-protocol";
import {
  forgetPiCompute,
  openPiComputeLease,
  piBrokerSessionId,
  piComputeKey,
  prewarmPiCompute,
  releasePiCompute,
  replayPiUnsaved,
  type PiComputeHost,
  type PiComputeLease,
  type PiComputeOwner,
  type PiComputeRecord,
  type PiPrewarmedCompute,
} from "./pi-agent-compute.js";
import { piAttachedCoding, type PiAttachedToolCall } from "./pi-attached-tools.js";
import type { ConversationImages } from "./conversation-images.js";
import { WORLD_ROOT } from "./workspace.js";
import {
  claimTurnBrokerRequest,
  preflightTurnBrokerRequest,
  TurnBrokerBodyTooLargeError,
  readTurnBrokerRequestBody,
  turnBrokerDenialResponse,
  turnBrokerStorageKey,
  turnBrokerTargetMatchesEngine,
  type TurnBrokerRecord,
} from "./turn-credential-broker.js";
import { ownerGateStub } from "./rpc-release.js";
import { BROWSER_BUDGET_MESSAGE } from "./browser-billing.js";
import { containerBudgetMessage } from "./container-meter.js";
import { piAgentContainerSizeKeys, raiseAgentContainerSize, unsavedWorkspaceNote } from "./agent-container.js";
import {
  describeInstanceSize,
  initialInstanceSize,
  INSTANCE_TIERS,
  isOutOfMemoryFailure,
  sizeAfterOutOfMemory,
} from "./instance-size.js";

const toolResultErrorFields = (tool: string, result: { isError?: boolean; details?: unknown }) => {
  if (result.isError !== true) return { isError: false };
  const top = (result.details as { code?: unknown } | null | undefined)?.code;
  const failure = top as { code?: unknown; nestedTool?: unknown; executorErrorName?: unknown; tool?: { rawName?: unknown } } | undefined;
  const code = typeof top === "string" ? top : failure?.code;
  const nestedTool = tool === "code" && (failure?.nestedTool ?? failure?.tool?.rawName);
  const executorErrorName = tool === "code" && failure?.executorErrorName;
  return {
    isError: true,
    errorClass: typeof code === "string" && /^[A-Za-z0-9_.:-]{1,48}$/.test(code) ? code : "tool_result_error",
    ...(typeof nestedTool === "string" && /^[A-Za-z0-9_$.:/-]{1,160}$/.test(nestedTool) ? { nestedTool } : {}),
    ...(typeof executorErrorName === "string" && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(executorErrorName) ? { executorErrorName } : {}),
  };
};

const ATTACHED_CALL_SENT_KEY = "attachedCallSent:";
const PARKED_COMPUTE_KEY = "piComputeParked:";
const PARKED_COMPUTE_MAX_MS = 20 * 60_000;
const ATTACHED_CALL_SENT_KEEP_MS = 6 * 60 * 60_000;

type AttachedCallSent = { at: number; turnId: string; attemptGeneration: number; settled: boolean };
type ParkedPiCompute = PiComputeRecord & { parkedAt: number };

const attachedCallSentPrefix = (agentConversationId: number): string => `${ATTACHED_CALL_SENT_KEY}${agentConversationId}:`;
const BINDING_WAIT_MS = 120_000;
const CAPABILITY_RENEW_MS = 60_000;
const BROWSER_BUDGET_CHECK_MS = 60_000;
const ORIGIN_STOP_HOLD_MS = 5_000;
const PI_AGENT_STATE_KEY = "piAgentState";
const CLIENT_HISTORY_PAGE = 200;
const CLIENT_FRAME_BYTES = 512 * 1024;

export type PiExecution = CloudExecutionSelection;

const CLAUDE_CODE_SCOPE = "cloud";

export type PiAuthority = {
  ownerId: string;
  ownerGeneration: string;
  conversationId: string;
  audience: ManagedModelAudience;
  budgetMicroCents: number;
  lighterUntil?: number;
  execution: PiExecution;
};

type PiAgentState = {
  version: 1;
  authority: PiAuthority;
  models: StellaModelSpec[];
  skillsCatalog?: string;
  executionContext: ExecutionContextSnapshot;
  tools?: StellaToolSpec[];
  agentTools?: StellaToolSpec[];
  locale?: string;
  standing?: AccountStanding;
  memoryEnabled?: true;
  lastTurnId?: string;
};

export type PiDeviceAgents = {
  start(
    args: { key: string; deviceId: string; description: string; prompt: string; model?: string; parentThreadId?: string },
    authority: PiAuthority,
    parentTurnId: string,
  ): Promise<{ threadId: string; waiting?: boolean }>;
  message(
    args: { key: string; threadId: string; message: string },
    authority: PiAuthority,
    parentTurnId: string,
  ): Promise<AgentMessageDelivery | undefined>;
  stop(args: { key: string; threadId: string }, authority: PiAuthority, parentTurnId: string): Promise<AgentStopResult | void>;
};

export type PiThreadAgents = {
  check(model: string, authority: PiAuthority): void;
  start(
    args: {
      key: string;
      description: string;
      prompt: string;
      model: string;
      workspace?: import("@stella/contracts/turn-plane/turn-start").AgentWorkspaceSize;
      threadId?: string;
    },
    authority: PiAuthority,
    parentTurnId: string,
  ): Promise<{ threadId: string }>;
  message(args: { key: string; threadId: string; message: string }, authority: PiAuthority, parentTurnId: string): Promise<void>;
  stop(args: { key: string; threadId: string }, authority: PiAuthority, parentTurnId: string): Promise<AgentStopResult | void>;
};

const THREAD_AGENT_ENGINE = "agent-thread";

export type PiAgentLedgerEvent = {
  threadId: string;
  attempt: number;
  description: string;
  parentThreadId?: string;
  depth: number;
  turnId: string;
  authority: PiAuthority;
  workspace?: import("@stella/contracts/turn-plane/turn-start").AgentWorkspaceSize;
  ended?: {
    outcome: import("@stella/contracts/agent-status").AgentAttemptOutcome;
    text?: string;
    waitingFor?: string;
    wakers?: string[];
    finished?: true;
  };
};

export type PiAgentIdleEvent = {
  threadId: string;
  authority: PiAuthority;
  idle: boolean;
  waitingFor?: string;
  wakers?: string[];
};

export type PiAgentInfo = {
  description: string;
  attempt: number;
  origin?: AgentOrigin;
  files?: PiDeliveredFile[];
  running?: boolean;
};

export type PiDeliveredFile = { path: string; name: string; sizeBytes: number; contentType: string };

export type PiAgentFileDelivery = { threadId: string; deliver: (files: PiDeliveredFile[]) => Promise<void> };

export type PiThreadReport = {
  threadId: string;
  requestId: string;
  text: string;
  status?: import("@stella/contracts/agent-status").AgentAttemptOutcome;
  settled?: true;
  attemptGeneration?: number;
  files?: PiDeliveredFile[];
};

export type PiTurnSources = {
  orchestratorPrompt: string;
  personality: string | undefined;
  memory: StellaMemory;
  skillsCatalog: string | undefined;
  executionContext: ExecutionContextSnapshot;
  locale?: string;
  history?: boolean;
  standing?: AccountStanding;
};

export type PiTurnBinding = {
  turnId: string;
  capability: string;
  fetch: typeof fetch;
  authority: PiAuthority;
  stellaModels?: { model: StellaModelSpec; agentModel: StellaModelSpec };
  thinkingLevel: ModelThinkingLevel;
  sources: PiTurnSources;
  tools(): Promise<readonly CloudCodeSourceAgentTool[]>;
};

export type PiRuntimeEnv = Pick<
  Cloudflare.Env,
  "OWNER_GATES" | "WORLDS" | "DRIVE" | "BUILDER_SERVICE_SECRET"
> &
  Partial<
    Pick<
      Cloudflare.Env,
      | "AGENT_HOME"
      | "Sandbox"
      | "MODEL_GATEWAY"
      | "MODEL_GATEWAY_CONTROL"
      | "CAPABILITY_SIGNING_KEY"
      | "CAPABILITY_SIGNING_KID"
      | "SANDBOX_IDLE_TIMEOUT_MS"
      | "SANDBOX_STANDARD_TIER"
      | "CLOUD_BUILDER_PUBLIC_URL"
      | "BROWSER_GATEWAY"
    >
  > & {
    PI_UPGRADE_COPIES?: string;
    STELLA_HANDOFF_AT_TOKENS?: string;
  };

export type PiBrowserHandoff = {
  authority: PiAuthority;
  browser: CloudBrowserAuthority;
  toolCallId: string;
  suspension: CloudBrowserSuspension;
};

export type PiBrowserHandoffEnd = Pick<CloudBrowserResumeReceipt, "result" | "safeMessage">;

export type PiRuntimeOptions = {
  depthRecovery: import("./orchestrator/depth-recovery.js").DepthRecovery;
  storage: DurableObjectStorage;
  bridgeScope: string;
  env: PiRuntimeEnv;
  gatewayOrigin: string;
  journalStart(): Promise<JournalStart>;
  sessionHistory?: (conversationId: string, query: Record<string, unknown>) => Promise<unknown>;
  archivedEntries?: {
    read(
      piConversationId: number,
      options?: { beforeId?: number; limit?: number },
    ): Promise<{ entries: ReadonlyArray<{ id: number; record: unknown }>; hasOlder: boolean }>;
    has(piConversationId: number, beforeId?: number): boolean;
  };
  erasedSummary?: import("@stella/agent/stella/handoff").ErasedSummaryHost;
  /** Whether messages of this conversation were erased, so computers' summaries can't be taken. */
  erased?(): Promise<boolean>;
  simulateSafeguardBlocks?: boolean;
  waitUntil(work: Promise<unknown>): void;
  userWaiting(): boolean;
  /** The turn under way ends for the user's next message before it answered. */
  userCut(): Promise<void>;
  /** User chats being admitted while this run could make room; see next-message.ts. */
  userArriving(): ArrivingChats | undefined;
  report(error: unknown): void;
  log(event: string, fields: Record<string, unknown>): void;
  deliverNote(note: AgentNote, authority: PiAuthority): Promise<void>;
  noteLedgerReport(report: AgentReport, turnId: string, agent: PiAgentInfo): void;
  deliverThreadReport?(report: PiThreadReport): Promise<void>;
  /** Whether the parent already settled this attempt of a thread (a later report for it has nothing to deliver). */
  threadAttemptSettled?(threadId: string, attemptGeneration: number): Promise<boolean>;
  agentStarted?(event: PiAgentInfo & { threadId: string; turnId: string }): void;
  claimAgentSpare?: PiComputeHost["claimAgentSpare"];
  afterContainerSlotAcquired?: PiComputeHost["afterContainerSlotAcquired"];
  agentStopped?(event: PiAgentInfo & { threadId: string; turnId: string }): void;
  agentWaiting?(event: PiAgentInfo & { threadId: string; turnId: string; waitingFor: string }): void;
  wakeSources?(threadId: string, authority: PiAuthority): Promise<string[]>;
  agentStellaModel?(model: string, authority: PiAuthority): StellaModelSpec;
  agentsChanged?(): void;
  agentLedger?(event: PiAgentLedgerEvent): void;
  agentIdle?(event: PiAgentIdleEvent): void;
  deviceAgents?: PiDeviceAgents;
  threadAgents?: PiThreadAgents;
  agentDirectory?: {
    list(
      authority: PiAuthority,
      threadIds?: string[],
    ): Promise<{ agents: AgentDirectoryAgentRow[]; sessions: AgentDirectorySessionRow[] }>;
    message(
      authority: PiAuthority,
      args: { messageId: string; to: string; text: string; from: AgentMessageSender },
    ): Promise<AgentMessageDelivery>;
    stop(
      authority: PiAuthority,
      args: { controlRequestId: string; threadId: string; requesterThreadId?: string },
    ): Promise<AgentStopResult>;
    move?(
      authority: PiAuthority,
      args: { moveId: string; threadId: string; targetDeviceId: string; prompt: string; requesterThreadId?: string },
    ): Promise<AgentMoveResult>;
  };
  moveBrain?(authority: PiAuthority, host: Extract<PiBrainHost, { host: "device" }>, brief: string, model?: string): Promise<void>;
  heartbeat(): void;
  agentTools(authority: PiAuthority, delivery?: PiAgentFileDelivery): Promise<readonly CloudCodeSourceAgentTool[]>;
  browserHandoff?(handoff: PiBrowserHandoff, signal: AbortSignal | undefined): Promise<PiBrowserHandoffEnd>;
  agentGuard?(authority: PiAuthority, turnId: string): Promise<PiAgentGuard>;
  taskMemory?(authority: PiAuthority): Promise<{ main?: string; rules?: string } | null>;
  claudeCode?: ClaudeCodeTransport & {
    resolvedModel?(alias: string): string | undefined;
    contextWindow?(model: string): number | undefined;
  };
  images?: ConversationImages;
};

export type PiToolActivity = {
  toolCallId: string;
  name: string;
  phase: "start" | "end";
  args?: unknown;
  isError?: boolean;
  /** A call the model is still writing (its arguments so far): what it is about to do, before it runs. */
  writing?: boolean;
};

/** The tool call at the end of the reply the model is generating, while it writes it. */
const callBeingWritten = (view: { docs: Readonly<Record<string, unknown>> }): { id: string; name: string; arguments: unknown } | undefined => {
  const generation = (view.docs["pi.live"] as { generation?: { message?: { content?: unknown } } } | undefined)?.generation;
  const content = generation?.message?.content;
  const last = Array.isArray(content) ? (content.at(-1) as { type?: unknown; id?: unknown; name?: unknown; arguments?: unknown } | undefined) : undefined;
  return last?.type === "toolCall" && typeof last.id === "string" && typeof last.name === "string" && last.name
    ? { id: last.id, name: last.name, arguments: last.arguments }
    : undefined;
};

export type PiAgentGuard = {
  memoryEnabled?: boolean;
  fetch(request: Request): Promise<Response>;
  release(): Promise<void>;
  /** Releases once the requests it carries are answered. */
  retire(): Promise<void>;
};

export const contextFor = (signal?: AbortSignal): Context =>
  signal ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT;

export const thinkingLevelFor = (effort: AgentModelReasoningEffort | string): ModelThinkingLevel =>
  effort === "none" ? "off" : normalizeReasoningEffortLevel(effort);

const MEMORY_FIELDS: Record<string, "main" | "rules"> = {
  "~/.stella/memories/main.md": "main",
  "~/.stella/memories/rules.md": "rules",
};

export const memoryFromDocuments = (
  enabled: boolean,
  documents: ReadonlyArray<{ displayPath: string; content: string }>,
  erasedAt?: number,
): StellaMemory => {
  const memory: StellaMemory = { enabled };
  if (!enabled) return memory;
  if (erasedAt !== undefined) memory.erasedAt = erasedAt;
  for (const document of documents) {
    const field = MEMORY_FIELDS[document.displayPath];
    if (field && document.content.trim()) memory[field] = document.content;
  }
  return memory;
};

export const assistantText = (entry: EntryRecord | undefined): string => {
  const message = entry?.model?.[0];
  if (message?.role !== "assistant") return "";
  return message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
};

/**
 * `body` is the request's JSON in pieces, sent in order: images are filled in without joining a new copy of it.
 * Pieces still to be written come one at a time as the upload asks, so the whole request is never text at once.
 */
type Outgoing = {
  url: string;
  method: string;
  headers: Headers;
  signal?: AbortSignal | null;
  body: string[] | AsyncIterable<string>;
};

const UPLOAD_CHARS = 64 * 1024;

const REQUEST_SIZE_PREFIX = "piRequestBytes:";

/** Each agent's last request size, kept across restarts for admission. */
const requestSizes = (storage: DurableObjectStorage): RequestSizes => ({
  get: async (id) => await storage.get<number>(REQUEST_SIZE_PREFIX + String(id)),
  put: (id, size) => void storage.put(REQUEST_SIZE_PREFIX + String(id), size).catch(() => undefined),
});

/** Of the model calls a plan may have open at once, the ones agents leave to the user's own chat and the app. */
const PLACES_LEFT_FREE = 16;

/** The text as UTF-8, a piece at a time: encoding it whole would be one more copy of a large request. */
const utf8 = (pieces: string[] | AsyncIterable<string>): ReadableStream<Uint8Array> => {
  const encoder = new TextEncoder();
  const written = Array.isArray(pieces) ? undefined : pieces[Symbol.asyncIterator]();
  let left = "";
  let at = 0;
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        while (at >= left.length) {
          if (written) {
            const next = await written.next();
            if (next.done) break;
            left = next.value;
          } else if (Array.isArray(pieces) && pieces.length) left = pieces.shift()!;
          else break;
          at = 0;
        }
        if (at >= left.length) {
          left = "";
          controller.close();
          return;
        }
        let end = Math.min(at + UPLOAD_CHARS, left.length);
        const last = left.charCodeAt(end - 1);
        // Never between the halves of one character.
        if (end < left.length && last >= 0xd800 && last <= 0xdbff) end -= 1;
        controller.enqueue(encoder.encode(left.slice(at, end)));
        at = end;
      },
      cancel() {
        left = "";
        if (Array.isArray(pieces)) pieces.length = 0;
        else void written?.return?.();
      },
    },
    { highWaterMark: 0 },
  );
};

const joined = async (body: string[] | AsyncIterable<string>): Promise<string> => {
  if (Array.isArray(body)) return body.join("");
  let text = "";
  for await (const piece of body) text += piece;
  return text;
};

/**
 * The request with a body that is freed as it leaves, and word when all of it
 * has. A Request keeps the text it was made from for as long as it is
 * reachable, which for a waiting agent is the whole reply.
 */
const uploading = (
  { url, body, ...request }: Outgoing,
  onSent: ((bytes?: number) => void) | undefined,
): { upload: Request; answered: () => void } => {
  // Pieces still to be written have no length yet: those go without one, counted as they leave.
  let bytes = Array.isArray(body) ? body.reduce((sum, piece) => sum + Buffer.byteLength(piece), 0) : 0;
  const counted = Array.isArray(body)
    ? undefined
    : new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          bytes += chunk.byteLength;
          controller.enqueue(chunk);
        },
      });
  const { readable, writable } = counted ?? new FixedLengthStream(bytes);
  let waiting = true;
  void utf8(body)
    .pipeTo(writable)
    .then(
      () => {
        if (waiting) onSent?.(bytes);
      },
      // Refused before all of it was read: the response or the failed fetch says so.
      () => undefined,
    );
  return {
    upload: new Request(url, { ...request, body: readable, ...(counted ? { duplex: "half" } : {}) } as RequestInit),
    answered: () => {
      waiting = false;
    },
  };
};

const withBearer = (request: Request, capability: string): Request => {
  const headers = new Headers(request.headers);
  headers.set("authorization", `Bearer ${capability}`);
  return new Request(request, { headers });
};

const waitFor = async (ms: number, signal?: AbortSignal): Promise<void> => {
  signal?.throwIfAborted();
  await scheduler.wait(ms);
  signal?.throwIfAborted();
};

type ActiveRun = {
  run: AgentRun;
  authority: PiAuthority;
  turnId: string;
  sessionId: string;
  capability: { token: string; expiresAt: number };
  browser?: CloudBrowserClient;
  startedAt: number;
};

/**
 * An agent's runs share one owner fence lease: every message to a busy agent is another run, and the fence holds only
 * so many. The newest run opens it afresh, so it carries the memory choice of that moment.
 */
type AgentGuard = {
  /** From before a run opens it until the run has ended. */
  runs: Set<string>;
  guard?: PiAgentGuard;
  opening?: { ownerGeneration: string; guard: Promise<PiAgentGuard> };
};

type AgentLease = {
  lease: PiComputeLease;
  threadId: string;
  inFlight: number;
  drained?: { promise: Promise<void>; resolve(): void };
  used: boolean;
  linked: Set<string>;
  resized?: boolean;
};

const BROWSER_CHECKPOINT_MS = 30_000;

const LEASE_RENEW_MS = 3 * 60_000;

const PI_BROKER_TARGETS: ReadonlySet<string> = new Set([
  "drive",
  "turn-event",
  "search",
  "view",
  "activity",
  "memory",
  "thread-history",
  "user-ask",
  "code-connect",
  "cloud-browser",
  "agent-tool",
  "native-api",
]);

const KEEPER_OWN_TOOLS: ReadonlySet<string> = new Set(["code", "web", ...STELLA_FIRST_TOOLS]);

// The workspace gives one call 15 minutes. A card waits for less, counted from the start of the code call that asked it,
// and then stays with the user without the call (contracts UserAskWaiting).
const CARD_WAIT_MAX_MS = 11 * 60_000;
const CARD_WAIT_MIN_MS = 5_000;
const CARD_WAIT_MS_ARG = "__waitMs";
const CARD_SAVED_CHECK_ARG = "__savedOnly";
const CARD_CALL_ID_ARG = "__toolCallId";
const CARD_CALL_ID_MAX = 128;

/** The call's id as the workspace gives it to the card's store, which takes no longer ones. A nested call's own number is at the end. */
const cardCallId = (callId: string): string =>
  callId.length <= CARD_CALL_ID_MAX ? callId : `${callId.slice(0, CARD_CALL_ID_MAX - 33)}~${callId.slice(-32)}`;

const ANSWER_KEEPALIVE_MS = 15_000;
const SPACE = new TextEncoder().encode(" ");

/**
 * The answer to a call that may wait minutes for the user. A connection silent for that long is cut on the way, so
 * spaces go out until the answer does; JSON allows them before its value. `no-transform` keeps them from being held back.
 */
const keptAliveAnswer = (answering: Promise<PiAgentToolResponse>): Response => {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const send = (bytes: Uint8Array) => Effect.tryPromise(() => writer.write(bytes));
  const signs = send(SPACE).pipe(Effect.andThen(Effect.sleep(ANSWER_KEEPALIVE_MS)), Effect.forever);
  void Effect.runPromise(
    Effect.raceFirst(Effect.promise(() => answering), signs).pipe(
      Effect.flatMap((body) => send(new TextEncoder().encode(JSON.stringify(body)))),
      Effect.andThen(Effect.tryPromise(() => writer.close())),
      Effect.ignore,
    ),
  );
  return new Response(readable, {
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store, no-transform" },
  });
};

const keeperWakersKey = (threadId: string) => `piKeeperWakers:${threadId}`;

const keeperWakersOf = (work: AgentBackgroundWork): string[] => {
  const named = work.commands.map((command) => backgroundWorkName(command.slice(0, 160)));
  const unnamed = work.running - named.length;
  return unnamed > 0
    ? [...named, unnamed === 1 ? "background work of yours that ended, whose report is on its way" : `${unnamed} more pieces of your background work`]
    : named;
};
const LEASE_STOP_WAIT_MS = 30_000;
const deliveredFilesKey = (threadId: string) => `piAgentFiles:${threadId}`;
const REPORT_FILES_WAIT_MS = 15 * 60_000;

const answerLinkedPaths = (answer: string): string[] => [
  ...extractLocalFileLinkPaths(answer).map((linkedPath) =>
    linkedPath === "~" || linkedPath.startsWith("~/") ? `${WORLD_ROOT}${linkedPath.slice(1)}` : linkedPath,
  ),
  ...extractDriveLinkPaths(answer).map((drivePath) => `${WORLD_ROOT}/drive/${drivePath}`),
];
const threadCallKey = (threadId: string, attemptGeneration: number) => `thread:${threadId}:${attemptGeneration}`;
const THREAD_AGENT_PREFIX = "piThreadAgent:";

type ThreadAgent = { authority: PiAuthority; model?: StellaModelSpec; conversationId?: number };

const planModels = (executions: Iterable<PiExecution | undefined>): Model<"openai-responses">[] => {
  const plans = new Map<string, Model<"openai-responses">>();
  for (const execution of executions) {
    if (execution?.engine !== "chatgpt") continue;
    // Agents default to standard speed, including when their caller runs fast.
    const ids = execution.fastMode ? [execution.model, fastModeModel(execution.model, true)] : [execution.model];
    for (const id of ids) {
      if (plans.has(id)) continue;
      const plan = chatGptModel(id);
      if (plan) plans.set(id, plan);
    }
  }
  return [...plans.values()];
};

const providerModels = async (executions: Iterable<PiExecution | undefined>): Promise<Map<string, Model<Api>[]>> => {
  const byProvider = new Map<string, Model<Api>[]>();
  for (const execution of executions) {
    if (execution?.engine !== "provider") continue;
    const models = byProvider.get(execution.provider) ?? [];
    if (models.some((model) => model.id === execution.model)) continue;
    const model = await listedAccountProviderModel(execution.provider, execution.model);
    if (!model) continue;
    models.push(model);
    byProvider.set(execution.provider, models);
  }
  return byProvider;
};

const brokerFailure = (status: number): Response =>
  Response.json({ error: "Turn broker request failed." }, { status, headers: { "cache-control": "no-store" } });

type Opened = {
  harness: Harness;
  root: Conversation;
  rootSession: string;
  refreshTools(): void;
  agents: Pick<OpenStellaHarness, "startAgent" | "messageAgent" | "stopAgent" | "agentStanding" | "markCatchUp" | "recheckWaiting" | "threadHistory">;
};

const toolSpec = (tool: CloudCodeSourceAgentTool): StellaToolSpec => ({
  name: tool.name,
  description: tool.description,
  parameters: tool.parameters as unknown as Record<string, unknown>,
  ...(tool.replay ? { replay: tool.replay } : {}),
  ...(tool.demoted && !toolRequiresExplicitApproval(tool.approval)
    ? { codeOnly: { ...(tool.demoted.searchTerms ? { searchTerms: tool.demoted.searchTerms } : {}) } }
    : {}),
});

export type JournalRecordLike = {
  seq: number;
  kind: string;
  turnId: string;
  createdAtMs?: number;
  role?: "user" | "assistant" | "toolResult";
  hidden?: boolean;
  payload?: unknown;
  card?: unknown;
};

const PREWARM_SANDBOX_TTL_MS = 15_000;

export class PiConversationRuntime {
  readonly #options: PiRuntimeOptions;
  readonly #models = effectiveContextModels(createModels());
  readonly #codeCallsAt = new Map<string, number>();
  #reopening = false;
  #erasedOmitted = false;
  #prewarmedSandbox:
    | {
        ownerId: string;
        promise: Promise<PiPrewarmedCompute | null>;
        expiresAt: number;
      }
    | undefined;
  readonly #claudeCode: ClaudeCodeEngine | undefined;
  #opening: Promise<Opened> | undefined;
  #binding: PiTurnBinding | undefined;
  #turnTools: { binding: PiTurnBinding; tools: Promise<readonly CloudCodeSourceAgentTool[]> } | undefined;
  #state: PiAgentState | undefined;
  #memoryEnabled: boolean | undefined;
  readonly #threadAgents = new Map<string, ThreadAgent>();
  /** Stella models agents were started on by name, beside the conversation's own. */
  readonly #agentModels = new Map<string, StellaModelSpec>();
  #modelKey: string | undefined;
  readonly #runs = new Map<string, ActiveRun[]>();
  /**
   * Agents found with no run since this runtime opened. Listing the running agents reads each other agent's live
   * document; a conversation keeps every helper it ever had, so without this a list read thousands, and a start or
   * finish of many helpers at once asks for the list again with each.
   */
  readonly #idleAgents = new Set<number>();
  readonly #guards = new Map<AgentRun["agentConversationId"], AgentGuard>();
  readonly #traceAuthority = new Map<string, PiAuthority>();
  readonly #leases = new Map<number, Promise<AgentLease>>();
  readonly #driveMissing = new Map<number, string>();
  readonly #ending = new Map<string, { runs: number; ended: Promise<void>; resolve: () => void }>();
  readonly #live = new Map<string, AgentLease>();
  #brokerClaims: Promise<unknown> = Promise.resolve();
  readonly #brokerRecords = new Map<string, TurnBrokerRecord>();
  readonly #waiting = new Map<string, Set<() => void>>();
  #clientStream: ConversationEvents | undefined;
  #harnessRef: Harness | undefined;
  readonly #agentLog = agentLogSync({
    harness: () => this.#harnessRef,
    transport: () => this.#agentLogTransport(),
    report: (error) => this.#options.report(error),
    onAppend: (stat) => this.#options.log("pi_agent_log_append", stat),
    // Keep stored image references. A computer moving the task resolves them on import
    // (withImageBytes); expanding every log entry here duplicates the entire image batch.
    context: BACKGROUND_CONTEXT,
  });

  constructor(options: PiRuntimeOptions) {
    this.#options = options;
    const transport = options.claudeCode;
    if (transport) {
      const engine = createClaudeCodeEngine({
        transport,
        builtins: "never",
        resolveModel: (alias) => transport.resolvedModel?.(alias),
        reportedContextWindow: (model) => transport.contextWindow?.(model),
        sessions: {
          read: async (piSessionId) =>
            await options.storage.get<ClaudeCodeSessionRecord>(`${CLAUDE_CODE_SESSION_KEY}${piSessionId}`),
          write: async (piSessionId, record) => {
            await options.storage.put(`${CLAUDE_CODE_SESSION_KEY}${piSessionId}`, record);
          },
        },
        report: options.report,
      });
      this.#models.setProvider(engine.provider());
      engine.onProviderChange((provider) => this.#models.setProvider(provider));
      engine.onStatus((session, status) =>
        options.log("claude_code_status", { role: session.role, state: status.state }),
      );
      engine.onCompaction((session, compaction) => {
        if (session.role !== "orchestrator" || session.threadId) return;
        void (async () => {
          const { harness, root } = await this.open();
          const recorded = await recordEngineCompaction(
            harness,
            root,
            { ...compaction, engine: "claude-code" },
            contextFor(),
          );
          options.log("claude_code_compaction_recorded", { recorded, summaryChars: compaction.summary.length });
        })().catch((error: unknown) => options.report(error));
      });
      this.#claudeCode = engine;
    }
  }

  async boundTurn(signal: AbortSignal): Promise<PiTurnBinding> {
    return await this.#turn(signal);
  }

  agentRunBinding(threadId: string): { turnId: string; authority: PiAuthority } {
    if (this.#options.threadAgents) {
      throw new Error("In the cloud, Claude Code runs only Stella's own turns; her agents run in containers of their own.");
    }
    let latest: ActiveRun | undefined;
    for (const runs of this.#runs.values()) {
      for (const active of runs) {
        if (active.run.threadId === threadId && (!latest || active.startedAt >= latest.startedAt)) latest = active;
      }
    }
    if (!latest) throw new Error("This agent has no admitted run to carry its Claude Code turn.");
    return { turnId: latest.turnId, authority: latest.authority };
  }

  stopClaudeCode(): void {
    this.#claudeCode?.abort(CLAUDE_CODE_SCOPE, { agents: true });
  }

  #notify(key: string): void {
    const waiters = this.#waiting.get(key);
    if (!waiters) return;
    this.#waiting.delete(key);
    for (const ready of waiters) ready();
  }

  async #await<T>(key: string, ready: () => T | undefined, refusal: string, signal?: AbortSignal | null): Promise<T> {
    const now = ready();
    if (now !== undefined) return now;
    const timeout = AbortSignal.timeout(BINDING_WAIT_MS);
    const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
    return await new Promise<T>((resolve, reject) => {
      let waiters = this.#waiting.get(key);
      if (!waiters) this.#waiting.set(key, (waiters = new Set()));
      const onStop = () => {
        waiters.delete(wake);
        reject(signal?.aborted ? (signal.reason ?? new Error("aborted")) : new Error(refusal));
      };
      const wake = () => {
        const value = ready();
        if (value === undefined) {
          let next = this.#waiting.get(key);
          if (!next) this.#waiting.set(key, (next = new Set()));
          next.add(wake);
          return;
        }
        stop.removeEventListener("abort", onStop);
        resolve(value);
      };
      if (stop.aborted) return onStop();
      stop.addEventListener("abort", onStop, { once: true });
      waiters.add(wake);
    });
  }

  #turn(signal?: AbortSignal | null): Promise<PiTurnBinding> {
    return this.#await("root", () => this.#binding, "No Stella turn is running to carry this model request.", signal);
  }

  #agentRun(sessionId: string, signal?: AbortSignal | null): Promise<ActiveRun> {
    return this.#await(
      sessionId,
      () => this.#runs.get(sessionId)?.at(-1),
      "This agent has no admitted run to carry its model request.",
      signal,
    );
  }

  /** How many of Stella's own model calls this agent's account may have open; undefined on the user's own plan or key. */
  #gatewayPlaces(id: ConversationId): number | undefined {
    for (const runs of this.#runs.values()) {
      const active = runs.at(-1);
      if (active?.run.agentConversationId !== id) continue;
      const { execution, audience, ownerId } = active.authority;
      if (execution.engine !== "stella" || isUncappedAccount(this.#options.env, ownerId)) return undefined;
      return PLAN_CATALOG[normalizeBillingPlan(audience)].limits.modelRequestsAtOnce - PLACES_LEFT_FREE;
    }
    return undefined;
  }

  async #openGuard(run: AgentRun, authority: PiAuthority, turnId: string): Promise<PiAgentGuard | undefined> {
    const { agentGuard } = this.#options;
    if (!agentGuard) return undefined;
    const held: AgentGuard = this.#guards.get(run.agentConversationId) ?? { runs: new Set() };
    this.#guards.set(run.agentConversationId, held);
    held.runs.add(run.runId);
    // Every unfinished run resumes at once after a restart: they open one lease together.
    while (held.opening && held.opening.ownerGeneration !== authority.ownerGeneration) {
      await held.opening.guard.catch(() => undefined);
    }
    held.opening ??= {
      ownerGeneration: authority.ownerGeneration,
      guard: agentGuard(authority, turnId)
        .then((guard) => {
          void held.guard?.retire().catch((error: unknown) => this.#options.report(error));
          held.guard = guard;
          return guard;
        })
        .finally(() => {
          held.opening = undefined;
        }),
    };
    return await held.opening.guard;
  }

  /** Called for every run that tried to begin, also one that failed to. */
  async #endGuard(run: AgentRun): Promise<void> {
    const held = this.#guards.get(run.agentConversationId);
    if (!held) return;
    held.runs.delete(run.runId);
    if (held.runs.size > 0) return;
    this.#guards.delete(run.agentConversationId);
    await held.opening?.guard.catch(() => undefined);
    await held.guard?.release();
  }

  async #runCapability(active: ActiveRun): Promise<string> {
    if (active.capability.expiresAt - Date.now() > CAPABILITY_RENEW_MS) return active.capability.token;
    active.capability = await this.#mint(active.authority, active.turnId);
    return active.capability.token;
  }

  async #mint(authority: PiAuthority, turnId: string): Promise<{ token: string; expiresAt: number }> {
    const execution = authority.execution;
    if (execution.engine === "anthropic") return { token: "", expiresAt: Number.MAX_SAFE_INTEGER };
    const minted = await mintTurnCapability(this.#options.env, {
      ownerId: authority.ownerId,
      ownerGeneration: authority.ownerGeneration,
      turnId,
      conversationId: authority.conversationId,
      execution,
      audience: authority.audience,
      budgetMicroCents: authority.budgetMicroCents,
      ...(authority.lighterUntil !== undefined ? { lighterUntil: authority.lighterUntil } : {}),
      agentTypes: ["general"],
    });
    return { token: minted.token, expiresAt: minted.expiresAt };
  }

  async #agentFetch(active: ActiveRun, request: Request): Promise<Response> {
    const { env } = this.#options;
    const gateway = env.MODEL_GATEWAY;
    const control = env.MODEL_GATEWAY_CONTROL;
    if (!gateway || !control) throw new Error("Model gateway is not configured.");
    if (active.authority.execution.engine === "anthropic") {
      throw new Error("A Claude Code agent sends no model request through the gateway.");
    }
    const capability = await this.#runCapability(active);
    const guard = this.#guards.get(active.run.agentConversationId)?.guard;
    if (this.#options.agentGuard && !guard) throw new Error("This agent has no owner lease to carry its model request.");
    const send = (value: Request) => (guard ? guard.fetch(value) : gateway.fetch(value));
    if (active.authority.execution.engine !== "stella") return await send(withBearer(request, capability));
    return await fetchWithManagedCancellation({
      request: withBearer(request, capability),
      capability,
      control: control as unknown as ModelGatewayControl,
      waitUntil: (work) => this.#options.waitUntil(work),
      fetch: send,
    });
  }

  /** Undefined for a request without a JSON body. */
  async #outgoing(input: string | URL | Request, init: RequestInit | undefined): Promise<Outgoing | undefined> {
    const given: unknown = init?.body;
    const pieces = given instanceof JsonPieces ? given : undefined;
    const request =
      !(input instanceof Request) && (typeof init?.body === "string" || pieces) ? undefined : new Request(input, init);
    if (request && (request.method !== "POST" || !request.body)) return undefined;
    const headers = new Headers(request?.headers ?? init?.headers);
    const type = headers.get("content-type") ?? "";
    if (type && !type.includes("json")) return undefined;
    headers.delete("content-length");
    const sent = {
      url: request?.url ?? String(input),
      method: request?.method ?? init?.method ?? "POST",
      headers,
      signal: request?.signal ?? init?.signal,
    };
    if (pieces) {
      const images = this.#options.images;
      return { ...sent, body: images ? images.rewritePieces(pieces) : (async function* () { yield* pieces; })() };
    }
    const text = request ? await request.clone().text() : (init!.body as string);
    return { ...sent, body: this.#options.images ? await this.#options.images.rewriteBody(text) : [text] };
  }

  #access(): StellaGatewayAccess {
    return {
      relayBaseUrl: gatewayRelayBaseUrl(this.#options.gatewayOrigin),
      capability: async () => "stella-routed",
      fetch: markTakesJsonPieces(async (input: string | URL | Request, init?: RequestInit, route?: StellaRequestRoute) => {
        let outgoing = await this.#outgoing(input, init);
        const plain = outgoing ? undefined : new Request(input, init);
        const signal = outgoing?.signal ?? plain?.signal;
        input = "";
        init = undefined;
        const { rootSession } = await this.open();
        if (!route?.sessionId || route.sessionId === rootSession) {
          const turn = await this.#turn(signal);
          const { url, body, ...request } = outgoing ?? { url: "" };
          // The conversation's own turn, one at a time: it goes as one string, as before.
          if (body) Object.assign(request, { body: await joined(body) });
          return await turn.fetch(withBearer(plain ?? new Request(url, request), turn.capability));
        }
        const run = await this.#agentRun(route.sessionId, signal);
        if (!outgoing) return await this.#agentFetch(run, plain!);
        const { upload, answered } = uploading(outgoing, route.onRequestSent);
        outgoing = undefined;
        try {
          return await this.#agentFetch(run, upload);
        } finally {
          answered();
        }
      }),
    };
  }

  async #agentState(): Promise<PiAgentState> {
    this.#state ??= await this.#options.storage.get<PiAgentState>(PI_AGENT_STATE_KEY);
    if (!this.#state) throw new Error("No Stella turn has run in this conversation yet.");
    return this.#state;
  }

  async #setModels(state: Pick<PiAgentState, "models" | "authority"> | undefined): Promise<void> {
    if (!state && this.#threadAgents.size === 0) return;
    const models = [...(state?.models ?? [])];
    for (const model of [...[...this.#threadAgents.values()].map((agent) => agent.model), ...this.#agentModels.values()]) {
      if (model && !models.some((known) => known.agentType === model.agentType && known.alias === model.alias)) {
        models.push(model);
      }
    }
    const executions = [
      state?.authority.execution,
      ...[...this.#threadAgents.values()].map((agent) => agent.authority.execution),
    ];
    const plans = planModels(executions);
    const byok = await providerModels(executions);
    const key = JSON.stringify([
      models,
      plans.map((plan) => plan.id),
      [...byok].map(([provider, entries]) => [provider, entries.map((entry) => entry.id)]),
    ]);
    if (key === this.#modelKey) return;
    const access = this.#access();
    this.#models.setProvider(stellaProvider({ access, models }));
    if (plans.length > 0) {
      this.#models.setProvider(
        chatGptProvider({
          models: plans,
          transport: { baseUrl: access.relayBaseUrl, fetch: access.fetch },
        }),
      );
    }
    for (const [providerId, entries] of byok) {
      this.#models.setProvider(
        accountByokProvider({
          providerId,
          models: entries,
          transport: {
            gatewayOrigin: this.#options.gatewayOrigin,
            fetch: (request, route) => access.fetch(request, undefined, route),
          },
        }),
      );
    }
    this.#modelKey = key;
  }

  #rootModel(execution: PiExecution) {
    if (execution.engine === "anthropic") {
      if (!this.#claudeCode) throw new Error("Claude Code can't run in this conversation's cloud.");
      return this.#claudeCode.ensureModel(fastModeModel(execution.model, execution.fastMode));
    }
    return execution.engine === "chatgpt"
      ? { provider: CHATGPT_PROVIDER_ID, modelId: fastModeModel(execution.model, execution.fastMode) }
      : execution.engine === "provider"
        ? { provider: execution.provider, modelId: execution.model }
        : stellaModelRef("orchestrator", execution.model);
  }

  #sources(): StellaContextSources {
    const turn = async (): Promise<PiTurnSources> => (await this.#turn()).sources;
    return {
      env: "cloud",
      agentPrompt: async (id) =>
        id === "agents/orchestrator.md" ? (await turn()).orchestratorPrompt : bundledPrompt(id),
      personality: async () => (await turn()).personality,
      memory: async () => (await turn()).memory,
      taskMemory: async () => {
        const state = await this.#agentState();
        if (!(this.#memoryEnabled ?? state.memoryEnabled) || !this.#options.taskMemory) return undefined;
        return (await this.#options.taskMemory(state.authority)) ?? undefined;
      },
      skillsCatalog: async () => this.#binding?.sources.skillsCatalog ?? (await this.#agentState()).skillsCatalog,
      executionContext: async () =>
        this.#binding?.sources.executionContext ?? (await this.#agentState()).executionContext,
      locale: async () => (this.#binding ? this.#binding.sources.locale : (await this.#agentState()).locale),
      account: async () => {
        const standing = this.#binding ? this.#binding.sources.standing : (await this.#agentState()).standing;
        return standing ? { signedIn: true, standing } : { signedIn: true };
      },
      codeHistory: async () => true,
      workerGuidance: async () => generalAgentWorldGuidance(),
    };
  }

  #turnToolsFor(binding: PiTurnBinding): Promise<readonly CloudCodeSourceAgentTool[]> {
    if (this.#turnTools?.binding !== binding) {
      const tools = binding.tools();
      this.#turnTools = { binding, tools };
      tools.catch(() => {
        if (this.#turnTools?.tools === tools) this.#turnTools = undefined;
      });
    }
    return this.#turnTools.tools;
  }

  #tools(): StellaToolHost {
    return {
      specs: (role) => (role === "orchestrator" ? this.#state?.tools : this.#state?.agentTools) ?? [],
      bridgeScope: this.#options.bridgeScope,
      trace: (threadId, update) => {
        const authority = this.#runOf(threadId)?.authority ?? this.#traceAuthority.get(threadId);
        if (!authority) return;
        this.#traceAuthority.delete(threadId);
        this.#traceAuthority.set(threadId, authority);
        while (this.#traceAuthority.size > 200) this.#traceAuthority.delete(this.#traceAuthority.keys().next().value!);
        void this.#ownerCall(authority, "activity.trace", { conversationId: authority.conversationId, agentId: threadId, ...update }).catch(() => undefined);
      },
      run: async (call, context) => {
        if (call.role !== "orchestrator" && STELLA_FIRST_TOOLS.includes(call.name)) {
          return await this.#options.depthRecovery.start(() => this.#workerCard(call, context), context.abortSignal);
        }
        if (call.role !== "orchestrator" && call.name === ATTACHED_CODE_TOOL_NAME) {
          return await this.#options.depthRecovery.start(() => this.#workerCode(call, context), context.abortSignal);
        }
        const signal = context.abortSignal;
        const active = call.role === "orchestrator" ? undefined : this.#runOf(call.threadId);
        const tools =
          call.role === "orchestrator"
            ? await this.#turnToolsFor(await this.#turn(signal))
            : await this.#options.agentTools(
                (await this.#agentState()).authority,
                call.threadId ? this.#fileDelivery(call.threadId) : undefined,
              );
        const found = tools.find((candidate) => candidate.name === call.name);
        if (!found) throw new Error(`${call.name} is not available here.`);
        const tool =
          call.withheld?.length && "without" in found && typeof found.without === "function"
            ? (found.without as (names: readonly string[]) => CloudCodeSourceAgentTool)(call.withheld)
            : found;
        const started = Date.now();
        const fields = { role: call.role, tool: call.name, callId: call.callId };
        try {
          const execute = async () => await tool.execute(call.callId, call.args, signal);
          const result = call.role === "orchestrator" ? await execute() : await this.#options.depthRecovery.start(execute, signal);
          this.#options.log("pi_tool_ran", { ...fields, ms: Date.now() - started, ...toolResultErrorFields(call.name, result) });
          return {
            content: result.content as StellaToolOutcome["content"],
            details: result.details,
            ...(result.isError ? { isError: true } : {}),
          };
        } catch (error) {
          if (isAgentToolSuspendedError(error) && active) {
            return await this.#handBrowserToUser(active, call.callId, error.suspension, signal);
          }
          this.#options.log("pi_tool_failed", {
            ...fields,
            ms: Date.now() - started,
            message: error instanceof Error ? error.message : String(error),
          });
          throw error;
        }
      },
    };
  }

  async #workerCode(call: StellaToolCall, context: Context): Promise<StellaToolOutcome> {
    const active = this.#runOf(call.threadId);
    if (!active) throw new Error("code runs only while this task is running.");
    this.#codeCallsAt.set(call.callId, Date.now());
    const result = await this.#attachedTool(
      {
        conversationId: active.run.agentConversationId,
        callId: call.callId,
        toolName: ATTACHED_CODE_TOOL_NAME,
        params: call.args,
      },
      context,
    ).finally(() => this.#codeCallsAt.delete(call.callId));
    const text = result.outcome.kind === "ok" ? result.outcome.text : result.outcome.message;
    return {
      content: [
        { type: "text", text: text || "(no output)" },
        ...result.authorizedImages.map((image) => ({ type: "image" as const, data: image.data, mimeType: image.mimeType })),
      ],
      ...(result.details === undefined || result.details === null ? {} : { details: result.details }),
      ...(result.outcome.kind === "error" ? { isError: true } : {}),
    };
  }

  /**
   * A task's card, asked from its code and already past Stella: it runs in the task's code keeper, beside the code call
   * that waits for it, because only that process may open what the user types into a login card.
   */
  async #workerCard(call: StellaToolCall, context: Context): Promise<StellaToolOutcome> {
    const active = this.#runOf(call.threadId);
    if (!active) throw new Error(`${call.name} runs only while this task is running.`);
    const { threadId } = active.run;
    const check = call.args[CARD_SAVED_CHECK_ARG] === true;
    const asker = call.callId.slice(0, Math.max(0, call.callId.lastIndexOf("/")));
    const askedAt = this.#codeCallsAt.get(asker) ?? Date.now();
    const callId = cardCallId(call.callId);
    const signal = context.abortSignal;
    // Ending the call that waits (its cell ended without it, or the task was stopped) takes the card back, and leaves
    // the workspace to the code call beside it.
    const giveUp = () => {
      if (check || this.#reopening) return;
      void this.#ownerCall(active.authority, "userAsks.taskWithdraw", { threadId, callId }).catch((error: unknown) => this.#options.report(error));
    };
    signal?.throwIfAborted();
    signal?.addEventListener("abort", giveUp, { once: true });
    try {
      const result = await this.#attachedTool(
        {
          conversationId: active.run.agentConversationId,
          callId: check ? `${call.callId}:saved` : call.callId,
          toolName: call.name,
          params: { ...call.args, [CARD_CALL_ID_ARG]: callId, [CARD_WAIT_MS_ARG]: Math.max(CARD_WAIT_MIN_MS, CARD_WAIT_MAX_MS - (Date.now() - askedAt)) },
        },
        withoutAbortSignal(context),
      );
      const text = result.outcome.kind === "ok" ? result.outcome.text : result.outcome.message;
      const details = result.details as { outcome?: unknown; savedHere?: unknown; reason?: unknown } | null | undefined;
      // Only what the Stella-first screen reads goes on record; the answer itself goes to the cell that asked.
      return {
        content: [{ type: "text", text: text || "(no output)" }],
        ...(details?.outcome === undefined
          ? {}
          : {
              details: {
                outcome: details.outcome,
                ...(details.outcome === "not_saved" ? { savedHere: details.savedHere, reason: details.reason } : {}),
              },
            }),
        ...(result.outcome.kind === "error" ? { isError: true } : {}),
      };
    } finally {
      signal?.removeEventListener("abort", giveUp);
    }
  }

  async #openCards(threadId: string): Promise<Array<{ kind: string; state: string; title: string; key: string }>> {
    const { authority } = await this.#agentState();
    const open = await this.#ownerCall<{ asks: Array<{ kind: string; state: string; title: string; key: string }> }>(authority, "userAsks.taskOpen", { threadId });
    return open.asks;
  }

  /** Whether the user already has this very card, so asking again goes on with it instead of through Stella anew. */
  async #cardIsOpen(threadId: string, tool: string, args: Record<string, unknown>): Promise<boolean> {
    let key: string;
    if (tool === REQUEST_SECURE_INPUT_TOOL) {
      const field = (value: unknown, max: number) => (typeof value === "string" ? value.trim().slice(0, max) : "");
      const service = field(args.service, 120);
      const account = field(args.account, 120);
      key = userAskCardKey({
        kind: "secure_input",
        purpose: field(args.purpose, 300),
        fields: [],
        ...(service ? { save: { service, ...(account ? { account } : {}), label: "", ...(args.replace_saved === true || args.replaceSaved === true ? { replacing: true } : {}) } } : {}),
      });
    } else {
      const prepared = prepareAskUser(args, { orchestrator: false });
      if (!prepared.ok || "cardResult" in prepared || prepared.card) return false;
      key = userAskCardKey({ kind: "question", questions: prepared.questions });
    }
    return (await this.#openCards(threadId)).some((card) => card.key === key);
  }

  async #keeperWakers(threadId: string): Promise<string[]> {
    for (const leasing of this.#leases.values()) {
      const held = await leasing.catch(() => undefined);
      if (held?.threadId !== threadId || !held.used) continue;
      const wakers = await held.lease.codeWakers().catch(() => undefined);
      if (wakers !== undefined) return [...wakers];
    }
    return (await this.#options.storage.get<string[]>(keeperWakersKey(threadId))) ?? [];
  }

  #runOf(threadId: string | undefined): ActiveRun | undefined {
    if (!threadId) return undefined;
    for (const runs of this.#runs.values()) {
      const active = runs.find((candidate) => candidate.run.threadId === threadId);
      if (active) return active;
    }
    return undefined;
  }

  #browser(active: ActiveRun | undefined): CloudBrowserClient | undefined {
    const gateway = this.#options.env.BROWSER_GATEWAY;
    if (!gateway || !this.#options.browserHandoff) return undefined;
    if (!active) {
      return createCloudBrowserClient(async () => {
        throw new Error("The cloud browser is only available while this agent is running.");
      });
    }
    if (active.browser) return active.browser;
    const transport = gatewayBrowserTransport(gateway, this.#browserAuthority(active));
    let budgetCheckedAt = 0;
    active.browser = createCloudBrowserClient(async (command, signal) => {
      if (command.action !== "browser.close" && Date.now() - budgetCheckedAt > BROWSER_BUDGET_CHECK_MS) {
        const access = await ownerGateStub(this.#options.env.OWNER_GATES, active.authority.ownerId).billingAccess();
        if (!access.allowed) throw new Error(access.usageLimit?.message || BROWSER_BUDGET_MESSAGE);
        budgetCheckedAt = Date.now();
      }
      const started = Date.now();
      const forwarded = await transport(command, signal);
      this.#options.log("pi_browser_command", {
        threadId: active.run.threadId,
        action: command.action,
        status: forwarded.status,
        ms: Date.now() - started,
      });
      return forwarded;
    });
    return active.browser;
  }

  #browserAuthority(active: ActiveRun): CloudBrowserAuthority {
    return {
      ownerId: active.authority.ownerId,
      ownerGeneration: active.authority.ownerGeneration,
      conversationId: active.authority.conversationId,
      threadId: active.run.threadId,
      turnId: active.turnId,
      attemptGeneration: 1,
    };
  }

  async #handBrowserToUser(
    active: ActiveRun,
    toolCallId: string,
    suspension: CloudBrowserSuspension,
    signal: AbortSignal | undefined,
  ): Promise<StellaToolOutcome> {
    const fields = {
      threadId: active.run.threadId,
      interactionId: suspension.interactionId,
      kind: suspension.interactionKind,
    };
    this.#options.log("pi_browser_handoff_started", fields);
    const browser = this.#browserAuthority(active);
    try {
      const end = await this.#options.browserHandoff!(
        { authority: active.authority, browser, toolCallId, suspension },
        signal,
      );
      this.#options.log("pi_browser_handoff_ended", { ...fields, result: end.result });
      return {
        content: [{ type: "text", text: end.safeMessage }],
        details: { browserHandoff: { interactionId: suspension.interactionId, result: end.result } },
        ...(end.result === "approved" ? {} : { isError: true }),
      };
    } catch (error) {
      const gateway = this.#options.env.BROWSER_GATEWAY;
      if (gateway) await cancelGatewayHandoff(gateway, browser, suspension).catch(() => undefined);
      this.#options.log("pi_browser_handoff_failed", {
        ...fields,
        message: error instanceof Error ? error.message : String(error),
      });
      throw error;
    } finally {
      active.browser?.resumed();
    }
  }

  async #providerSession(harness: Harness, conversationId: ConversationId, context: Context): Promise<string> {
    const existing = await harness.snapshot(ProviderDoc, conversationId, context);
    if (existing) return existing.sessionId;
    let created: string | undefined;
    await harness.commit(async (tx) => {
      created = (await tx.doc(ProviderDoc, conversationId)).sessionId;
      return undefined;
    }, context);
    if (!created) throw new Error(`Conversation ${conversationId} has no provider session.`);
    return created;
  }

  #gate(authority: PiAuthority) {
    return ownerGateStub(this.#options.env.OWNER_GATES, authority.ownerId);
  }

  #agents(): StellaAgentsHost {
    return {
      rootPlacement: { kind: "cloud" },
      cardIsOpen: (threadId, tool, args) => this.#cardIsOpen(threadId, tool, args),
      openCards: async (threadId) => (await this.#openCards(threadId)).filter((card) => card.state === "pending"),
      wakeSources: async (threadId: string) => [
        // A card is named by the account's store, which has every one the user still has.
        ...(await this.#keeperWakers(threadId)).filter((waker) => !waker.startsWith("the user's answer to ")),
        ...((await this.#options.wakeSources?.(threadId, (await this.#agentState()).authority)) ?? []),
      ],
      place: (destination) => {
        if (destination.kind !== "device") return { kind: "cloud" };
        if (this.#options.deviceAgents) return { kind: "device", deviceId: destination.deviceId };
        return { error: `This conversation cannot start an agent on device ${destination.deviceId}.` };
      },
      remote: (placement) => (placement.kind === "device" ? this.#deviceAgentHost(placement.deviceId) : undefined),
      ensureModel: async (ref) => {
        const alias = ref.provider === STELLA_PROVIDER_ID ? parseStellaModelId(ref.modelId)?.alias : undefined;
        if (!alias || !this.#options.agentStellaModel) return;
        const state = await this.#agentState();
        this.#agentModels.set(alias, this.#options.agentStellaModel(alias, state.authority));
        await this.#setModels(state);
      },
      agentModel: async (requested, caller, placement) => {
        if (placement) return { there: true };
        if (requested.startsWith("stella/") && caller.model?.provider === STELLA_PROVIDER_ID) {
          const effort = /^(.+):(low|medium|high|xhigh|max)$/.exec(requested);
          const thinkingLevel = (effort?.[2] as ModelThinkingLevel | undefined) ?? caller.thinkingLevel;
          return {
            runsOn: {
              model: { provider: STELLA_PROVIDER_ID, modelId: stellaModelId("general", effort?.[1] ?? requested) },
              ...(thinkingLevel ? { thinkingLevel } : {}),
            },
          };
        }
        const threads = this.#options.threadAgents;
        if (!threads) {
          const { reference, fastMode } = splitPlanSpeed(requested);
          const claude = /^claude-code(?:\/([^:]+))?(?::(low|medium|high|xhigh|max))?$/.exec(reference);
          if (claude && caller.model?.provider === CLAUDE_CODE_PROVIDER_ID && this.#claudeCode) {
            const model = claude[1] ?? splitFastMode(caller.model.modelId).reference;
            if (fastMode && !supportsClaudeFastMode(model)) throw new Error("Claude fast mode requires Opus or Fable.");
            const thinkingLevel = (claude[2] as ModelThinkingLevel | undefined) ?? caller.thinkingLevel;
            return {
              runsOn: {
                model: this.#claudeCode.ensureModel(fastModeModel(model, fastMode)),
                ...(thinkingLevel ? { thinkingLevel } : {}),
              },
            };
          }
          throw new Error(`Agents here can't run on "${requested}". Omit model to use the configured one.`);
        }
        threads.check(requested, (await this.#agentState()).authority);
        return { engine: THREAD_AGENT_ENGINE };
      },
      defaultAgentModel: (caller) =>
        caller.model?.provider === CLAUDE_CODE_PROVIDER_ID && this.#options.threadAgents ? "default" : undefined,
      engine: (id) => (id === THREAD_AGENT_ENGINE ? this.#threadAgentHost() : undefined),
      execution: this.#execution(),
      agentLog: {
        kick: (conversationId) => this.#agentLog.kick(conversationId),
        importInto: async (agentConversationId, threadId, context) => {
          const harness = this.#harnessRef;
          const transport = this.#agentLogTransport();
          const conversation = harness ? await harness.conversation(agentConversationId, context) : undefined;
          if (!harness || !transport || !conversation) throw new Error("this conversation isn't open in the cloud yet.");
          return await importAgentLog(harness, conversation, transport, threadId, context);
        },
      },
      beginAgentRun: (run, context) => this.#options.depthRecovery.start(async () => {
        this.#idleAgents.delete(run.agentConversationId);
        const authority = await this.#onAgentModel(await this.#runAuthority(run, context), run, context);
        const turnId = `pi:${authority.conversationId}:${run.runId}`;
        const admission = await this.#options.depthRecovery.run("admit", () => retryAfterDeploy(async () => await this.#gate(authority).admit({
          lane: "agent",
          managedAgentRun: authority.execution.engine === "stella",
          turnId,
          conversationId: authority.conversationId,
          expectedGeneration: authority.ownerGeneration,
        })));
        if (!admission.ok) throw new Error(admission.message);
        // Bind the signed capability to this run's actual hold, never a parent
        // or dispatch allowance shared by several parallel agents.
        authority.budgetMicroCents = admission.snapshot.allowance.budgetMicroCents;
        const { harness, root } = await this.open();
        const guard = await this.#openGuard(run, authority, turnId).catch(async (error: unknown) => {
          await this.#gate(authority).release({ turnId }).catch(() => undefined);
          throw error;
        });
        if (guard?.memoryEnabled !== undefined) this.#memoryEnabled = guard.memoryEnabled;
        const active: ActiveRun = {
          run,
          authority,
          turnId,
          sessionId: await this.#providerSession(harness, run.agentConversationId, context),
          capability: await this.#mint(authority, turnId),
          startedAt: Date.now(),
        };
        const runs = this.#runs.get(active.sessionId) ?? [];
        runs.push(active);
        this.#runs.set(active.sessionId, runs);
        this.#runStarted(run.threadId);
        this.#notify(active.sessionId);
        this.#options.heartbeat();
        this.#options.log("pi_agent_run_started", {
          conversationId: authority.conversationId,
          threadId: run.threadId,
          turnId,
          startedAt: active.startedAt,
        });
        void this.#lease(run.agentConversationId as ConversationId, active, context).catch((error: unknown) =>
          this.#options.report(error),
        );
        await this.#recordAgentRun(run, authority, turnId, context).catch((error: unknown) => this.#options.report(error));
        if (run.parentConversationId !== root.id) return;
        const info = await this.#agentInfo(run.threadId, context);
        const cardTurnId = this.#cardTurnId(run.threadId, info);
        if (cardTurnId) this.#options.agentStarted?.({ threadId: run.threadId, turnId: cardTurnId, ...info });
        this.#options.agentsChanged?.();
      }, context.abortSignal),
      agentStopped: async ({ threadId }, context) => {
        const info = await this.#agentInfo(threadId, context);
        const turnId = this.#cardTurnId(threadId, info);
        if (turnId) this.#options.agentStopped?.({ threadId, turnId, ...info });
      },
      runNote: async (run) => {
        const held = await this.#leases.get(run.agentConversationId)?.catch(() => undefined);
        if (!held?.used || !(await held.lease.ready.then(() => true, () => false))) return undefined;
        const pressure = await held.lease.probePressure();
        if (pressure?.resizedTo !== undefined) held.resized = true;
        return pressure?.note;
      },
      endAgentRun: async (run, context, end) => {
        let ended: ActiveRun | undefined;
        for (const [sessionId, runs] of this.#runs) {
          const index = runs.findIndex((active) => active.run.runId === run.runId);
          if (index < 0) continue;
          [ended] = runs.splice(index, 1);
          if (runs.length === 0) this.#runs.delete(sessionId);
          break;
        }
        if (run.parentConversationId === (await this.open()).root.id) this.#options.agentsChanged?.();
        if (ended?.browser?.used()) {
          await ended.browser
            .checkpoint(AbortSignal.timeout(BROWSER_CHECKPOINT_MS))
            .catch((error: unknown) => this.#options.report(error));
        }
        try {
          const busy = [...this.#runs.values()].some((runs) =>
            runs.some((active) => active.run.agentConversationId === run.agentConversationId),
          );
          if (!busy) {
            await this.#endLease(run.agentConversationId, end ?? {}).catch((error: unknown) => this.#options.report(error));
          } else if (end?.answer) {
            const held = await this.#leases.get(run.agentConversationId)?.catch(() => undefined);
            for (const linkedPath of answerLinkedPaths(end.answer)) held?.linked.add(linkedPath);
          }
        } finally {
          if (ended) this.#runEnded(ended.run.threadId);
        }
        await this.#endGuard(run).catch((error: unknown) => this.#options.report(error));
        const authority = ended?.authority ?? this.#state?.authority;
        if (!authority) return;
        const outcome = agentRunOutcome(end);
        if (outcome && (!end?.waiting || end.waitingFor !== undefined)) {
          await this.#recordAgentRun(
            run,
            authority,
            ended?.turnId ?? `pi:${authority.conversationId}:${run.runId}`,
            context,
            end?.waitingFor !== undefined
              ? { ...outcome, waitingFor: end.waitingFor, ...(end.wakers ? { wakers: end.wakers } : {}) }
              : end?.finished && !end.answer
                ? { ...outcome, finished: true }
                : outcome,
          ).catch((error: unknown) => this.#options.report(error));
        }
        if (end?.waitingFor !== undefined && run.parentConversationId === (await this.open()).root.id) {
          const info = await this.#agentInfo(run.threadId, context);
          const cardTurnId = this.#cardTurnId(run.threadId, info);
          if (cardTurnId) this.#options.agentWaiting?.({ threadId: run.threadId, turnId: cardTurnId, ...info, waitingFor: end.waitingFor });
        }
        await this.#options.depthRecovery.run("release", () =>
          this.#gate(authority).release({ turnId: ended?.turnId ?? `pi:${authority.conversationId}:${run.runId}` }),
        )
          .catch((error: unknown) => this.#options.report(error));
        this.#options.log("pi_agent_run_ended", { threadId: run.threadId, turnId: ended?.turnId });
      },
      reportsFromLedger: () => true,
      deliverReport: async (report, context) => {
        const attemptGeneration = report.origin ? await this.#threadAttemptOf(report.requestId, context) : undefined;
        // Runs are tracked per thread, so a report for an attempt the parent already settled (another steer's
        // reporter) would otherwise wait out the next attempt's runs for nothing.
        const settled =
          attemptGeneration !== undefined &&
          (await this.#options.threadAttemptSettled?.(report.threadId, attemptGeneration)) === true;
        if (!settled) await this.#agentRunsEnded(report.threadId);
        const { authority } = await this.#agentState();
        if (report.origin) {
          const filesKey = deliveredFilesKey(report.threadId);
          const files = report.settled ? undefined : await this.#options.storage.get<PiDeliveredFile[]>(filesKey);
          await this.#options.deliverThreadReport?.({
            threadId: report.threadId,
            requestId: report.requestId,
            text: report.text,
            ...(report.status ? { status: report.status } : {}),
            ...(report.settled ? { settled: true as const } : {}),
            ...(attemptGeneration !== undefined ? { attemptGeneration } : {}),
            ...(files?.length ? { files } : {}),
          });
          if (files) await this.#options.storage.delete(filesKey);
          return;
        }
        if (report.settled) return;
        const filesKey = deliveredFilesKey(report.threadId);
        const files = await this.#options.storage.get<PiDeliveredFile[]>(filesKey);
        const info = await this.#agentInfo(report.threadId, context);
        this.#options.noteLedgerReport(
          report,
          this.#binding?.turnId ?? this.#state?.lastTurnId ?? `pi:${authority.conversationId}`,
          files?.length ? { ...info, files } : info,
        );
        this.#options.log("pi_agent_report_delivered", { threadId: report.threadId, files: files?.length ?? 0 });
        if (files) await this.#options.storage.delete(filesKey);
      },
      deliverNote: async (note) => {
        const { authority } = await this.#agentState();
        await this.#options.deliverNote(note, authority);
      },
      ...(this.#options.agentDirectory ? { directory: this.#directory(this.#options.agentDirectory) } : {}),
    };
  }

  #directory(threads: NonNullable<PiRuntimeOptions["agentDirectory"]>): AgentDirectoryHost {
    const sessionHistory = this.#options.sessionHistory;
    return {
      conversationId: async () => (await this.#agentState()).authority.conversationId,
      history: async (args) =>
        await this.#ownerCall<AgentLogCalls["agentLogs.history"]["result"]>(
          (await this.#agentState()).authority,
          "agentLogs.cloudHistory",
          args,
        ),
      ...(sessionHistory
        ? { sessionHistory: async ({ conversationId, query }) => await sessionHistory(conversationId, query) }
        : {}),
      list: async (_context, options) => {
        const threadIds = options?.threadIds?.length ? options.threadIds : undefined;
        return {
          ...(await threads.list((await this.#agentState()).authority, threadIds)),
          ...(threadIds ? { threadIdsRead: true as const } : {}),
        };
      },
      message: async ({ key, to, text, from }) => {
        const { authority } = await this.#agentState();
        return await threads.message(authority, {
          messageId: `pi-msg:${authority.conversationId}:${key}`.replace(/[^A-Za-z0-9._:-]/g, "_").slice(0, 128),
          to,
          text,
          from,
        });
      },
      stop: async ({ key, threadId, requesterThreadId }) => {
        const { authority } = await this.#agentState();
        return await threads.stop(authority, {
          controlRequestId: `pi-stop:${authority.conversationId}:${key}`.replace(/[^A-Za-z0-9._:-]/g, "_").slice(0, 128),
          threadId,
          ...(requesterThreadId ? { requesterThreadId } : {}),
        });
      },
      ...(threads.move
        ? {
            move: async ({ key, threadId, to, message, requesterThreadId }) => {
              const { authority } = await this.#agentState();
              return await threads.move!(authority, {
                moveId: `pi-move:${authority.conversationId}:${key}`.replace(/[^A-Za-z0-9._:-]/g, "_").slice(0, 128),
                threadId,
                targetDeviceId: to,
                prompt: message,
                ...(requesterThreadId ? { requesterThreadId } : {}),
              });
            },
          }
        : {}),
    };
  }

  #threadAgentHost(): RemoteAgentHost | undefined {
    const threads = this.#options.threadAgents;
    if (!threads) return undefined;
    const scope = async () => {
      const { authority } = await this.#agentState();
      return { authority, parentTurnId: this.#binding?.turnId ?? this.#state?.lastTurnId ?? `pi:${authority.conversationId}` };
    };
    return {
      start: async (args) => {
        if (!args.model) throw new Error("An agent thread here needs the model it runs on.");
        const { authority, parentTurnId } = await scope();
        return await threads.start({ ...args, model: args.model }, authority, parentTurnId);
      },
      message: async (args) => {
        const { authority, parentTurnId } = await scope();
        await threads.message(args, authority, parentTurnId);
      },
      stop: async (threadId) => {
        const { authority, parentTurnId } = await scope();
        return await threads.stop({ key: `stop:${threadId}:${Date.now()}`, threadId }, authority, parentTurnId);
      },
    };
  }

  #deviceAgentHost(deviceId: string): RemoteAgentHost | undefined {
    const devices = this.#options.deviceAgents;
    if (!devices) return undefined;
    const scope = async () => {
      const { authority } = await this.#agentState();
      return { authority, parentTurnId: this.#binding?.turnId ?? this.#state?.lastTurnId ?? `pi:${authority.conversationId}` };
    };
    return {
      start: async (args) => {
        const { authority, parentTurnId } = await scope();
        if (args.model && /^claude-code(?:[/:]|$)/u.test(args.model)) {
          const listed = await this.#gate(authority)
            .devices()
            .catch(() => undefined);
          const there = listed?.devices.find((entry) => entry.deviceId === deviceId);
          const name = there?.label?.trim() || deviceId;
          if (there?.online && there.availability && !there.availability.capabilities.includes("claude-code")) {
            throw new Error(
              `${name} isn't signed in to Claude Code, so a Claude Code agent can't run there. Ask the user to sign in to Claude on ${name} (in the Account menu there) and try again, or start the agent in the cloud with destination "cloud".`,
            );
          }
        }
        return await devices.start({ ...args, deviceId }, authority, parentTurnId);
      },
      message: async (args) => {
        const { authority, parentTurnId } = await scope();
        return await devices.message(args, authority, parentTurnId);
      },
      stop: async (threadId) => {
        const { authority, parentTurnId } = await scope();
        return await devices.stop({ key: `stop:${threadId}:${Date.now()}`, threadId }, authority, parentTurnId);
      },
    };
  }

  async #recordAgentRun(
    run: AgentRun,
    authority: PiAuthority,
    turnId: string,
    context: Context,
    ended?: PiAgentLedgerEvent["ended"],
  ): Promise<void> {
    if (!this.#options.agentLedger) return;
    if (run.parentConversationId === (await this.open()).root.id) {
      if ((await this.#agentInfo(run.threadId, context)).origin) {
        const idle = ended?.outcome === "completed" && ended.waitingFor !== undefined;
        this.#options.agentIdle?.({
          threadId: run.threadId,
          authority,
          idle,
          ...(idle ? { waitingFor: ended.waitingFor, ...(ended.wakers ? { wakers: ended.wakers } : {}) } : {}),
        });
        return;
      }
    }
    const workspace = ended
      ? undefined
      : (await (await this.open()).harness.snapshot(StellaAgentDoc, run.agentConversationId, context))?.workspace;
    this.#options.agentLedger({
      threadId: run.threadId,
      attempt: run.attempt,
      description: run.description,
      ...(run.parentThreadId ? { parentThreadId: run.parentThreadId } : {}),
      depth: run.depth,
      turnId,
      authority,
      ...(workspace ? { workspace } : {}),
      ...(ended ? { ended } : {}),
    });
  }

  async #agentInfo(threadId: string, context: Context): Promise<PiAgentInfo> {
    const { harness, root } = await this.open();
    const state = await harness.snapshot(StellaAgentsDoc, root.id, context);
    const calls = agentCallReporters(state?.calls, threadId).length;
    const agent = state?.agents[threadId];
    const live =
      agent && !agent.remote ? await harness.snapshot(LiveDoc, agent.conversationId as ConversationId, context) : undefined;
    return {
      description: agent?.description ?? threadId,
      attempt: Math.max(1, calls),
      ...(agent?.origin ? { origin: agent.origin } : {}),
      running: live?.run !== undefined,
    };
  }

  #cardTurnId(threadId: string, info: PiAgentInfo): string | undefined {
    if (info.origin) return undefined;
    return this.#binding?.turnId ?? this.#state?.lastTurnId;
  }

  #owner(authority: PiAuthority): PiComputeOwner {
    return { ownerId: authority.ownerId, ownerGeneration: authority.ownerGeneration, conversationId: authority.conversationId };
  }

  #computeHost(): PiComputeHost {
    return {
      images: this.#options.images,
      storeDetails: (stream) => stagePiDetails(piDatabase(this.#options.storage), stream),
      env: this.#options.env,
      storage: this.#options.storage,
      log: this.#options.log,
      ...(this.#options.claimAgentSpare ? { claimAgentSpare: this.#options.claimAgentSpare } : {}),
      ...(this.#options.afterContainerSlotAcquired
        ? { afterContainerSlotAcquired: this.#options.afterContainerSlotAcquired }
        : {}),
    };
  }

  async #attachedTool(
    call: PiAttachedToolCall,
    context: Context,
    retry?: { resume: boolean },
  ): Promise<SerializedAgentToolResult> {
    const toolRequestedAt = Date.now();
    const toolT0 = performance.now();
    const { harness } = await this.open();
    const agentConversationId = call.conversationId as ConversationId;
    const sessionId = await this.#providerSession(harness, agentConversationId, context);
    const active = await this.#agentRun(sessionId, context.abortSignal);
    const leaseStart = performance.now();
    const held = await this.#lease(agentConversationId, active, context).catch((error: unknown) => {
      const budget = containerBudgetMessage(error);
      throw budget ? new Error(budget) : error;
    });
    const isFirstTool = !held.used;
    held.inFlight += 1;
    if (!held.drained) {
      let resolve!: () => void;
      const promise = new Promise<void>((done) => (resolve = done));
      held.drained = { promise, resolve };
    }
    const signal = context.abortSignal;
    const stop = () => {
      void this.#endLease(agentConversationId, { aborted: true }).catch((error: unknown) => this.#options.report(error));
    };
    signal?.addEventListener("abort", stop, { once: true });
    let toolResult: SerializedAgentToolResult | undefined;
    let oomCheckNeeded = false;
    try {
      signal?.throwIfAborted();
      held.used = true;
      await held.lease.ready;
      const leaseReadyAt = Date.now();
      const leaseWaitMs = Math.round(performance.now() - leaseStart);
      const callStart = performance.now();
      const { record } = held.lease;
      const sentKey = `${attachedCallSentPrefix(agentConversationId)}${record.turnId}:${call.callId}`;
      const resume = retry?.resume ?? ((await this.#options.storage.get<AttachedCallSent>(sentKey)) !== undefined);
      const sent: AttachedCallSent = {
        at: Date.now(),
        turnId: record.turnId,
        attemptGeneration: record.attemptGeneration,
        settled: false,
      };
      await this.#options.storage.put(sentKey, sent);
      let result: SerializedAgentToolResult | "not_dispatched";
      try {
        result = await held.lease.call({
          toolCallId: call.callId,
          toolName: call.toolName,
          params: call.params,
          ...(resume ? { resume: true } : {}),
        });
      } finally {
        await this.#options.storage.put(sentKey, { ...sent, settled: true });
        if (resume) {
          void this.#releaseParked(agentConversationId, false).catch((error: unknown) => this.#options.report(error));
        }
      }
      // Only a pre-dispatch refusal can be retried. Preserve resume-only delivery
      // across generations, even if the previous daemon never saw this request.
      if (result === "not_dispatched") {
        if (retry) throw new Error("The replacement workspace was lost before the call could be sent.");
        signal?.throwIfAborted();
        return this.#attachedTool(call, context, { resume });
      }
      if (isFirstTool) {
        this.#options.log("pi_agent_first_tool_timing", {
          conversationId: active.authority.conversationId,
          threadId: active.run.threadId,
          turnId: active.turnId,
          toolName: call.toolName,
          requestedAt: toolRequestedAt,
          leaseReadyAt,
          finishedAt: Date.now(),
          leaseWaitMs,
          callMs: Math.round(performance.now() - callStart),
          totalMs: Math.round(performance.now() - toolT0),
        });
      }
      toolResult = result;
      const fromSize = held.lease.record.size;
      if (fromSize && sizeAfterOutOfMemory(fromSize) !== null && !STELLA_FIRST_TOOLS.includes(call.toolName)) {
        const text = result.outcome.kind === "error" ? result.outcome.message : result.outcome.text;
        oomCheckNeeded =
          fromSize === "compact" ||
          result.outcome.kind === "error" ||
          isOutOfMemoryFailure({ message: text }) ||
          /(?:exit\s*code|exitCode|code)\s*[:=]\s*(?:137|null)\b|\bKilled\b/i.test(text);
      }
    } catch (error) {
      if (error instanceof Error && error.message === CLOUD_DRIVE_VIEW_MISSING_ERROR) {
        this.#driveMissing.set(agentConversationId, active.turnId);
      }
      const budget = containerBudgetMessage(error);
      // Keep the bridge alive for quiesce when the next tool was denied.
      const drop = this.#dropLease(agentConversationId, held, Boolean(budget)).catch((dropError: unknown) => this.#options.report(dropError));
      if (budget) await drop;
      throw budget ? new Error(budget) : error;
    } finally {
      signal?.removeEventListener("abort", stop);
      held.inFlight -= 1;
      if (!held.inFlight) {
        held.drained?.resolve();
        held.drained = undefined;
      }
    }
    if (oomCheckNeeded && toolResult) {
      const steppedUp = await this.#stepUpLeaseAfterOom(agentConversationId, active, held, toolResult).catch(
        (error: unknown) => {
          this.#options.report(error);
          return undefined;
        },
      );
      if (steppedUp) return steppedUp;
    }
    return toolResult!;
  }

  async #stepUpLeaseAfterOom(
    agentConversationId: ConversationId,
    active: ActiveRun,
    held: AgentLease,
    result: SerializedAgentToolResult,
  ): Promise<SerializedAgentToolResult | undefined> {
    const fromSize = held.lease.record.size;
    const fallbackNext = fromSize ? sizeAfterOutOfMemory(fromSize) : null;
    if (!fromSize || !fallbackNext) return undefined;
    const text = result.outcome.kind === "error" ? result.outcome.message : result.outcome.text;
    const pressure = await held.lease.probePressure().catch(() => undefined);
    const matchedText = isOutOfMemoryFailure({ message: text });
    const next = pressure?.resizedTo ?? (matchedText ? fallbackNext : undefined);
    if (!next) return undefined;
    await raiseAgentContainerSize(this.#options.storage, piAgentContainerSizeKeys(held.threadId), next);
    held.resized = true;
    await held.drained?.promise;
    const current = this.#leases.get(agentConversationId);
    if (current && (await current.catch(() => undefined)) === held && this.#leases.get(agentConversationId) === current) {
      this.#leases.delete(agentConversationId);
      await this.#releaseLease(agentConversationId, held, {}, { renewing: true });
    }
    this.#options.log("pi_agent_oom_step_up", {
      conversationId: active.authority.conversationId,
      threadId: held.threadId,
      turnId: active.turnId,
      from: fromSize,
      to: next,
      fromInstanceType: INSTANCE_TIERS[fromSize].instanceType,
      toInstanceType: INSTANCE_TIERS[next].instanceType,
      kernelOom: pressure?.resizedTo !== undefined,
    });
    const note = `[Workspace: this agent's cloud container (${describeInstanceSize(fromSize)}) hit an out-of-memory limit during this call and has been upgraded to ${describeInstanceSize(next)} with your workspace files preserved. Your next tool call will run on the larger container (in-memory runtime variables were reset); continue from where you left off.]`;
    return result.outcome.kind === "error"
      ? { ...result, outcome: { kind: "error", message: `${result.outcome.message}\n\n${note}` } }
      : { ...result, outcome: { kind: "ok", text: `${result.outcome.text}\n\n${note}` } };
  }

  #execution(): StellaExecutionHost {
    return {
      agentTarget: async (deviceId, needs) => {
        if (deviceId.trim().toLowerCase() === AGENT_MOVE_CLOUD) return { deviceId: AGENT_MOVE_CLOUD, name: "Stella's cloud", here: true };
        const { authority } = await this.#agentState();
        const listed = await this.#gate(authority)
          .devices()
          .catch(() => undefined);
        if (!listed) return { error: "Couldn't read the connected devices list right now. Try again in a moment." };
        const device = findDeviceDestination(listed.devices, deviceId);
        if (!device) {
          return { error: `No connected device has the device_id or name ${deviceId}. Use a device_id from the connected devices list.` };
        }
        const name = device.label?.trim() || device.deviceId;
        if (!device.online) {
          return { error: offlineMoveRefusal(device, name, 'Carry on here, or tell Stella with send_message to "stella" if the work needs that computer.') };
        }
        const refusal = deviceRefusal(device, name);
        if (refusal) return { error: refusal };
        if (needs.claudeCode && device.availability && !device.availability.capabilities.includes("claude-code")) {
          return {
            error: `${name} isn't signed in to Claude Code, so you, on Claude Code, can't run there. Ask the user to sign in to Claude on ${name} (in the Account menu there) and try again.`,
          };
        }
        return { deviceId: device.deviceId, name };
      },
      moveAgent: async (move) => await this.#moveAgent(move),
      settleMove: async (move) => {
        const { authority } = await this.#agentState();
        return await this.#ownerCallSent<AgentThreadCalls["agentThreads.settleMove"]["result"]>(authority, "agentThreads.cloudSettleMove", {
          ownerGeneration: authority.ownerGeneration,
          moveId: await this.#handoffId(authority, move),
          threadId: move.threadId,
        });
      },
      standing: async (deviceId) => {
        const { authority } = await this.#agentState();
        const listed = await this.#gate(authority)
          .devices()
          .catch(() => undefined);
        const device = listed ? findDeviceDestination(listed.devices, deviceId) : undefined;
        return device ? deviceStanding(device) : undefined;
      },
      ...(this.#options.moveBrain
        ? {
            moveBrain: async (target, brief, context, model) => {
              if (target.kind !== "device") return { error: "You already run in the cloud." };
              const { authority } = await this.#agentState();
              const listed = await this.#gate(authority)
                .devices()
                .catch(() => undefined);
              if (!listed) return { error: "Couldn't read the connected devices list right now. Try again in a moment." };
              const device = findDeviceDestination(listed.devices, target.deviceId);
              if (!device) {
                return {
                  error: `No connected device has the device_id or name ${target.deviceId}. Use a device_id from the connected devices list, or "cloud".`,
                };
              }
              const name = device.label?.trim() || device.deviceId;
              const refusal = deviceRefusal(device, name) ?? (model ? deviceModelRefusal(device, model) : undefined);
              if (refusal) return { error: refusal };
              const turn = await this.#turn(context.abortSignal);
              await this.#options.moveBrain!(turn.authority, { host: "device", deviceId: device.deviceId, label: name }, brief, model);
              return { moved: { kind: "device", deviceId: device.deviceId, label: name } };
            },
            switchBrainModel: async (model, brief, context, callKey) => {
              const turn = await this.#turn(context.abortSignal);
              const requestId = (await sha256Hex(`${turn.turnId}\0${callKey}\0${model}`)).slice(0, 48);
              return await this.#ownerCall<{ label: string }>(turn.authority, "agentThreads.switchOwnModel", {
                ownerGeneration: turn.authority.ownerGeneration,
                conversationId: turn.authority.conversationId,
                requestId,
                pick: model,
                ...(brief ? { brief: switchedBrainBrief(model, brief) } : {}),
              });
            },
          }
        : {}),
    };
  }

  async #ownerCall<T>(authority: PiAuthority, name: string, args: unknown): Promise<T> {
    const response = (await this.#gate(authority).ownerInternal({
      name,
      args,
      ownerGeneration: authority.ownerGeneration,
    })) as RpcResponse<T>;
    if (!response.ok) {
      throw Object.assign(new Error(response.error.message), { code: response.error.code, reason: response.error.reason });
    }
    return response.value;
  }

  async #ownerCallSent<T>(authority: PiAuthority, name: string, args: unknown): Promise<T> {
    try {
      return await this.#ownerCall<T>(authority, name, args);
    } catch (error) {
      if (typeof (error as { code?: unknown } | null)?.code === "string") throw error;
      throw Object.assign(new Error(error instanceof Error ? error.message : String(error)), { code: "UNAVAILABLE" });
    }
  }

  #agentLogTransport(): AgentLogTransport | undefined {
    const authority = this.#state?.authority;
    if (!authority) return undefined;
    return {
      holder: AGENT_LOG_CLOUD_HOLDER,
      conversationId: authority.conversationId,
      append: async ({ threadId, records }) =>
        await this.#ownerCall<AgentLogCalls["agentLogs.append"]["result"]>(authority, "agentLogs.cloudAppend", {
          threadId,
          conversationId: authority.conversationId,
          records,
        }),
      read: async (args) => await this.#ownerCall<AgentLogCalls["agentLogs.read"]["result"]>(authority, "agentLogs.cloudRead", args),
    };
  }

  async #handoffId(authority: PiAuthority, move: Pick<AgentMove, "threadId" | "key">): Promise<string> {
    return `move:${(await sha256Hex(`${authority.conversationId}\0${move.threadId}\0${move.key}`)).slice(0, 40)}`;
  }

  async #moveAgent(move: AgentMove): Promise<{ where: string } | { error: string }> {
    if (move.deviceId === AGENT_MOVE_CLOUD) return { error: "You already run in the cloud." };
    try {
      await this.#agentLog.flush(move.agentConversationId);
    } catch (error) {
      return { error: `your conversation couldn't be saved (${error instanceof Error ? error.message : String(error)}).` };
    }
    const { authority } = await this.#agentState();
    const brief = move.brief.length > 6_000 ? `${move.brief.slice(0, 6_000)}\n[brief cut]` : move.brief;
    const model = agentMoveModel(move.model, move.thinkingLevel);
    const handoffId = await this.#handoffId(authority, move);
    const moved = await this.#ownerCallSent<AgentThreadCalls["agentThreads.handoff"]["result"]>(authority, "agentThreads.cloudHandoff", {
      ownerGeneration: authority.ownerGeneration,
      handoffId,
      threadId: move.threadId,
      conversationId: authority.conversationId,
      targetDeviceId: move.deviceId,
      prompt: movedAgentBrief("Stella's cloud", moveEnds({ name: "Stella's cloud" }, move).where, brief),
      ...(model ? { model } : {}),
      ...(move.scheduled ? { scheduled: true as const } : {}),
    });
    this.#options.log("pi_agent_moved", { threadId: move.threadId, to: move.deviceId });
    return { where: moved.where };
  }

  #prewarmSandbox(authority: PiAuthority): void {
    const now = Date.now();
    if (
      this.#prewarmedSandbox &&
      this.#prewarmedSandbox.ownerId === authority.ownerId &&
      this.#prewarmedSandbox.expiresAt > now
    ) {
      return;
    }
    const expiresAt = now + PREWARM_SANDBOX_TTL_MS;
    const promise = prewarmPiCompute(this.#computeHost(), this.#owner(authority)).catch(() => null);
    this.#prewarmedSandbox = { ownerId: authority.ownerId, promise, expiresAt };
    this.#options.waitUntil(
      promise.then(() => {
        if (this.#prewarmedSandbox && this.#prewarmedSandbox.expiresAt <= Date.now()) {
          this.#prewarmedSandbox = undefined;
        }
      }),
    );
  }

  #takePrewarmedSandbox(ownerId: string): Promise<PiPrewarmedCompute | null> | undefined {
    const entry = this.#prewarmedSandbox;
    this.#prewarmedSandbox = undefined;
    if (!entry || entry.ownerId !== ownerId || entry.expiresAt <= Date.now()) return undefined;
    return entry.promise;
  }

  async #lease(agentConversationId: ConversationId, active: ActiveRun, context: Context): Promise<AgentLease> {
    if (this.#driveMissing.get(agentConversationId) === active.turnId) throw new Error(CLOUD_DRIVE_VIEW_MISSING_ERROR);
    const current = this.#leases.get(agentConversationId);
    const held = current && (await current);
    if (this.#leases.get(agentConversationId) !== current) return this.#lease(agentConversationId, active, context);
    if (held && !held.lease.stale && (held.inFlight > 0 || held.lease.expiresAt - Date.now() > LEASE_RENEW_MS)) return held;
    // Publish one replacement promise before yielding. Concurrent callers must
    // neither race teardown nor release the new holder's slot or broker.
    const opening = (async (previous?: AgentLease): Promise<AgentLease> => {
      if (previous) {
        await previous.drained?.promise;
        await this.#releaseLease(agentConversationId, previous, {}, { renewing: true });
        context.abortSignal?.throwIfAborted();
      }
      const { authority } = active;
      const { harness } = await this.open();
      const role = await harness.snapshot(StellaAgentDoc, agentConversationId, context);
      const threadId = role?.threadId ?? active.run.threadId;
      if (role?.workspace) {
        await raiseAgentContainerSize(
          this.#options.storage,
          piAgentContainerSizeKeys(threadId),
          initialInstanceSize({ workspace: role.workspace, env: this.#options.env }),
        );
      }
      const lease = await openPiComputeLease(this.#computeHost(), {
        owner: this.#owner(authority),
        agentConversationId,
        threadId,
        turnId: active.turnId,
        ...(this.#prewarmedSandbox?.ownerId === authority.ownerId
          ? { prewarmed: this.#takePrewarmedSandbox(authority.ownerId) }
          : {}),
      });
      const held: AgentLease = { lease, threadId, inFlight: 0, used: false, linked: new Set() };
      this.#live.set(`${lease.record.turnId}:${lease.record.attemptGeneration}`, held);
      return held;
    })(held);
    this.#leases.set(agentConversationId, opening);
    opening.catch(() => {
      if (this.#leases.get(agentConversationId) === opening) this.#leases.delete(agentConversationId);
    });
    return await opening;
  }

  #runStarted(threadId: string): void {
    const current = this.#ending.get(threadId);
    if (current) {
      current.runs += 1;
      return;
    }
    let resolve!: () => void;
    const ended = new Promise<void>((done) => (resolve = done));
    this.#ending.set(threadId, { runs: 1, ended, resolve });
  }

  #runEnded(threadId: string): void {
    const current = this.#ending.get(threadId);
    if (!current) return;
    current.runs -= 1;
    if (current.runs > 0) return;
    this.#ending.delete(threadId);
    current.resolve();
  }

  async #agentRunsEnded(threadId: string): Promise<void> {
    const deadline = Date.now() + REPORT_FILES_WAIT_MS;
    for (let current = this.#ending.get(threadId); current; current = this.#ending.get(threadId)) {
      const left = deadline - Date.now();
      if (left <= 0) {
        this.#options.log("pi_agent_report_unwaited", { threadId });
        return;
      }
      await Promise.race([current.ended, scheduler.wait(left)]);
    }
  }

  async #endLease(agentConversationId: number, end: AgentRunEnd): Promise<void> {
    const current = this.#leases.get(agentConversationId);
    if (!current) return;
    this.#leases.delete(agentConversationId);
    const held = await current.catch(() => undefined);
    if (held) await this.#releaseLease(agentConversationId, held, end);
  }

  async #dropLease(agentConversationId: number, held: AgentLease, save = false): Promise<void> {
    const current = this.#leases.get(agentConversationId);
    if (!current || (await current.catch(() => undefined)) !== held) return;
    if (this.#leases.get(agentConversationId) !== current) return;
    this.#leases.delete(agentConversationId);
    await this.#releaseLease(agentConversationId, held, save ? {} : { aborted: true });
  }

  async #releaseLease(
    agentConversationId: number,
    held: AgentLease,
    end: AgentRunEnd,
    options: { renewing?: boolean } = {},
  ): Promise<void> {
    const { lease } = held;
    const { record } = lease;
    if (end.aborted) lease.abort();
    const up = !end.aborted && !lease.lost && held.used && (await lease.ready.then(() => true, () => false));
    let background: AgentBackgroundWork | undefined;
    if (up) {
      try {
        const linked = [...new Set([...held.linked, ...answerLinkedPaths(end.answer ?? "")])];
        const quiesced = await lease.quiesce(linked);
        if (quiesced.settled && !quiesced.unsaved?.world && linked.length) {
          await publishCloudFiles(this.#options.env, { ...record.owner, threadId: held.threadId, turnId: record.turnId }, "", linked)
            .catch((error: unknown) => this.#options.report(error));
        }
        background = quiesced.background;
        this.#options.log(
          quiesced.unsaved ? "pi_agent_save_failed" : quiesced.settled ? "pi_agent_quiesced" : "pi_agent_quiesce_unsettled",
          {
            threadId: held.threadId,
            delivered: quiesced.deliveredFiles.length,
            ...(background ? { background: background.running } : {}),
            ...(quiesced.unsaved
              ? {
                  ...(quiesced.unsaved.world ? { worldError: quiesced.unsaved.world.slice(0, 500) } : {}),
                  ...(quiesced.unsaved.drive ? { driveError: quiesced.unsaved.drive.slice(0, 500) } : {}),
                }
              : {}),
          },
        );
        if (quiesced.unsaved && !options.renewing) {
          const unsaved = quiesced.unsaved;
          await Promise.all([this.#agentState(), this.open()])
            .then(([{ authority }, { root }]) =>
              this.#options.deliverNote(
                {
                  rootConversationId: root.id,
                  threadId: held.threadId,
                  text: unsavedWorkspaceNote(held.threadId, unsaved),
                  requestId: `unsaved:${record.turnId}:${record.attemptGeneration}`,
                },
                authority,
              ),
            )
            .catch((error: unknown) => this.#options.report(error));
        }
      } catch (error) {
        this.#options.report(error);
      }
    }
    const holds = background !== undefined && !options.renewing;
    if (up && !options.renewing) {
      await (holds
        ? this.#options.storage.put(keeperWakersKey(held.threadId), keeperWakersOf(background!))
        : this.#options.storage.delete(keeperWakersKey(held.threadId))
      ).catch((error: unknown) => this.#options.report(error));
    }
    const resized = held.resized === true;
    lease.abort();
    await Promise.race([lease.ready.catch(() => undefined), scheduler.wait(LEASE_STOP_WAIT_MS)]);
    await lease
      .release({ warm: !end.aborted && !resized, ...(holds ? { background } : {}) })
      .catch((error: unknown) => this.#options.report(error));
    this.#live.delete(`${record.turnId}:${record.attemptGeneration}`);
    await forgetPiCompute(this.#computeHost(), piComputeKey(agentConversationId), record).catch((error: unknown) =>
      this.#options.report(error),
    );
    await this.#releaseParked(agentConversationId, true).catch((error: unknown) => this.#options.report(error));
    if (options.renewing) return; // Redelivery within the turn must still be resume-only.
    const sent = await this.#options.storage.list<AttachedCallSent>({ prefix: attachedCallSentPrefix(agentConversationId) });
    const done = [...sent].filter(([, marker]) => marker.settled).map(([key]) => key);
    if (done.length > 0) await this.#options.storage.delete(done);
  }

  async #callInFlight(agentConversationId: number, record: PiComputeRecord, now: number): Promise<boolean> {
    const sent = await this.#options.storage.list<AttachedCallSent>({ prefix: attachedCallSentPrefix(agentConversationId) });
    return [...sent.values()].some(
      (marker) =>
        !marker.settled &&
        marker.turnId === record.turnId &&
        marker.attemptGeneration === record.attemptGeneration &&
        now - marker.at < PARKED_COMPUTE_MAX_MS,
    );
  }

  async #releaseParked(agentConversationId: number, all: boolean): Promise<void> {
    const parked = await this.#options.storage.list<ParkedPiCompute>({ prefix: `${PARKED_COMPUTE_KEY}${agentConversationId}:` });
    const now = Date.now();
    for (const [key, record] of parked) {
      if (!all && now - record.parkedAt < PARKED_COMPUTE_MAX_MS && (await this.#callInFlight(agentConversationId, record, now))) {
        continue;
      }
      await this.#options.storage.delete(key);
      await releasePiCompute(this.#computeHost(), record).catch((error: unknown) => this.#options.report(error));
      await forgetPiCompute(this.#computeHost(), key, record).catch(() => undefined);
      this.#options.log("pi_agent_parked_lease_released", {
        turnId: record.turnId,
        attemptGeneration: record.attemptGeneration,
        parkedMs: now - record.parkedAt,
      });
    }
  }

  async #sweepLeases(): Promise<void> {
    await replayPiUnsaved(this.#computeHost()).catch((error: unknown) => this.#options.report(error));
    const now = Date.now();
    const left = await this.#options.storage.list<PiComputeRecord>({ prefix: "piCompute:" });
    for (const [key, record] of left) {
      const agentConversationId = Number(key.slice("piCompute:".length));
      if (this.#leases.has(agentConversationId) || record?.version !== 1) continue;
      if (await this.#callInFlight(agentConversationId, record, now)) {
        const parked: ParkedPiCompute = { ...record, parkedAt: now };
        await this.#options.storage.put(
          `${PARKED_COMPUTE_KEY}${agentConversationId}:${record.turnId}:${record.attemptGeneration}`,
          parked,
        );
        await this.#options.storage.delete(key);
        this.#options.log("pi_agent_lease_parked", { turnId: record.turnId, attemptGeneration: record.attemptGeneration });
        continue;
      }
      const released = releasePiCompute(this.#computeHost(), record).catch((error: unknown) => this.#options.report(error));
      await Promise.race([released, scheduler.wait(20_000)]);
      await forgetPiCompute(this.#computeHost(), key, record).catch(() => undefined);
      this.#options.log("pi_agent_lease_swept", { turnId: record.turnId, attemptGeneration: record.attemptGeneration });
    }
    const parked = await this.#options.storage.list<ParkedPiCompute>({ prefix: PARKED_COMPUTE_KEY });
    for (const [key, record] of parked) {
      if (now - record.parkedAt < PARKED_COMPUTE_MAX_MS) continue;
      await this.#options.storage.delete(key);
      const released = releasePiCompute(this.#computeHost(), record).catch((error: unknown) => this.#options.report(error));
      await Promise.race([released, scheduler.wait(20_000)]);
      await forgetPiCompute(this.#computeHost(), key, record).catch(() => undefined);
      this.#options.log("pi_agent_parked_lease_released", {
        turnId: record.turnId,
        attemptGeneration: record.attemptGeneration,
        parkedMs: now - record.parkedAt,
      });
    }
    const sent = await this.#options.storage.list<AttachedCallSent>({ prefix: ATTACHED_CALL_SENT_KEY });
    const stale = [...sent].filter(([, marker]) => now - marker.at > ATTACHED_CALL_SENT_KEEP_MS).map(([key]) => key);
    for (let index = 0; index < stale.length; index += 128) await this.#options.storage.delete(stale.slice(index, index + 128));
  }

  async handleBroker(request: Request): Promise<Response> {
    const turnId = request.headers.get(TURN_BROKER_HEADERS.turnId) ?? "";
    const attemptGeneration = Number(request.headers.get(TURN_BROKER_HEADERS.attemptGeneration));
    if (!turnId || !Number.isSafeInteger(attemptGeneration) || attemptGeneration < 1) return brokerFailure(401);
    const recordKey = turnBrokerStorageKey({ turnId, attemptGeneration });
    const initial = await this.#options.storage.get<TurnBrokerRecord>(recordKey);
    if (!initial) return brokerFailure(401);
    const preflight = await preflightTurnBrokerRequest({ record: initial, headers: request.headers, now: Date.now() });
    if (!preflight.ok) return turnBrokerDenialResponse(preflight);
    const { target } = preflight;
    if (request.method !== target.method) return brokerFailure(403);
    const held = this.#live.get(`${turnId}:${attemptGeneration}`);
    if (!held) return brokerFailure(410);
    const engine = this.#state?.authority.execution.engine ?? "stella";
    if (!PI_BROKER_TARGETS.has(target.kind) || !turnBrokerTargetMatchesEngine(target, engine)) {
      return brokerFailure(403);
    }
    let body: Uint8Array;
    try {
      body = await readTurnBrokerRequestBody(request, target.maxBodyBytes);
    } catch (error) {
      return brokerFailure(error instanceof TurnBrokerBodyTooLargeError ? 413 : 400);
    }
    const bodySha256 = [...new Uint8Array(await crypto.subtle.digest("SHA-256", body))]
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
    const { owner } = held.lease.record;
    const claim = this.#brokerClaims.then(async () => {
      const record =
        this.#brokerRecords.get(recordKey) ??
        (await this.#options.storage.get<TurnBrokerRecord>(recordKey));
      if (!record) return undefined;
      const claimed = await claimTurnBrokerRequest({
        record,
        live: {
          sessionId: piBrokerSessionId(owner.conversationId),
          ownerId: owner.ownerId,
          ownerGeneration: owner.ownerGeneration,
          turnId,
          attemptGeneration,
          active: this.#live.get(`${turnId}:${attemptGeneration}`) === held,
          canceled: false,
          terminal: false,
        },
        headers: request.headers,
        now: Date.now(),
        bodyBytes: body.byteLength,
        bodySha256,
      });
      if (claimed.ok && claimed.disposition === "claim") {
        if (this.#brokerRecords.size >= 64) this.#brokerRecords.clear();
        this.#brokerRecords.set(recordKey, claimed.record);
        await this.#options.storage.put(recordKey, claimed.record);
      } else if (!claimed.ok && (claimed.status === 410 || claimed.status === 401)) {
        this.#brokerRecords.delete(recordKey);
      }
      return claimed;
    });
    this.#brokerClaims = claim.catch(() => undefined);
    const claimed = await claim;
    if (!claimed) return brokerFailure(401);
    if (!claimed.ok) return turnBrokerDenialResponse(claimed);
    if (claimed.disposition !== "claim") return brokerFailure(409);
    let decoded: unknown;
    try {
      decoded = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(body));
    } catch {
      return brokerFailure(400);
    }
    if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) return brokerFailure(400);
    const payload = decoded as Record<string, unknown>;
    const turn = {
      ownerId: owner.ownerId,
      ownerGeneration: owner.ownerGeneration,
      turnId,
      attemptGeneration,
      kind: "agent" as const,
      conversationId: owner.conversationId,
      threadId: held.threadId,
    };
    if (target.kind === "search") {
      try {
        return await serveTurnSearchRequest(this.#options.env, turn, payload);
      } catch (error) {
        this.#options.report(error);
        return brokerFailure(502);
      }
    }
    if (payload.turnId !== turnId) return brokerFailure(403);
    try {
      if (target.kind === "agent-tool") return await this.#serveAgentTool(held, payload, request.signal);
      if (target.kind === "thread-history") return await this.#serveOwnHistory(held.threadId, payload);
      if (target.kind === "memory") return await serveAgentMemoryRequest(this.#options.env, turn, payload.args);
      if (target.kind === "activity") return await serveAgentActivityRequest(this.#options.env, turn, payload);
      if (target.kind === "code-connect") return await serveAgentCodeConnectRequest(this.#options.env, turn, payload);
      if (target.kind === "native-api") return await serveNativeApiRequest(this.#options.env, turn, payload);
      if (target.kind === "cloud-browser") {
        return await serveAgentBrowserRequest(this.#options.env, undefined, turn, payload, request.signal);
      }
      if (target.kind === "view" || target.kind === "user-ask") {
        const info = await this.#agentInfo(held.threadId, BACKGROUND_CONTEXT).catch(() => undefined);
        const described = { ...turn, cardsOutliveCalls: true as const, ...(info?.description ? { description: info.description } : {}) };
        return target.kind === "view"
          ? await serveAgentViewRequest(this.#options.env, described, payload, async (paths) => {
              for (const path of paths) held.linked.add(path);
            })
          : await serveTurnUserAskRequest(this.#options.env, described, payload);
      }
      if (target.kind === "drive") {
        return await serveTurnDriveRequest(
          this.#options.env,
          {
            ownerId: owner.ownerId,
            ownerGeneration: owner.ownerGeneration,
            turnId,
            kind: "agent",
            conversationId: owner.conversationId,
          },
          target.path,
          payload,
        );
      }
      if (payload.terminal === true) return brokerFailure(403);
      if (payload.kind === "output_files") await this.#noteDeliveredFiles(held.threadId, payload.payload);
      else this.#options.log("pi_agent_turn_event", { threadId: held.threadId, kind: String(payload.kind).slice(0, 64) });
      return Response.json({ ok: true }, { headers: { "cache-control": "no-store" } });
    } catch (error) {
      this.#options.report(error);
      return brokerFailure(502);
    }
  }

  async threadHistory(
    threadId: string | undefined,
    args: Record<string, unknown>,
    options: { agentsOnly?: boolean } = {},
  ): Promise<unknown> {
    const { harness, agents } = await this.open();
    const archive = this.#options.archivedEntries;
    return await agents.threadHistory(
      threadId,
      args,
      async (conversationId, query) =>
        await conversationHistoryQuery(
          harness,
          conversationId,
          query,
          BACKGROUND_CONTEXT,
          undefined,
          archive
            ? async (archived) => (await archive.read(archived)).entries.map((entry) => entry.record as EntryRecord)
            : undefined,
        ),
      BACKGROUND_CONTEXT,
      {
        hosted: (hostedThreadId) => this.#threadAgents.get(hostedThreadId)?.conversationId as ConversationId | undefined,
        ...(options.agentsOnly ? { agentsOnly: true } : {}),
      },
    );
  }

  async #serveOwnHistory(threadId: string, payload: Record<string, unknown>): Promise<Response> {
    const headers = { "cache-control": "no-store" };
    const args =
      payload.args && typeof payload.args === "object" && !Array.isArray(payload.args)
        ? (payload.args as Record<string, unknown>)
        : {};
    try {
      return Response.json({ ok: true, result: await this.threadHistory(threadId, args) }, { headers });
    } catch (error) {
      return Response.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { headers });
    }
  }

  async #codeAgentTools(threadId: string): Promise<PiRemoteToolSpec[] | undefined> {
    const active = this.#runOf(threadId);
    if (!active) return undefined;
    try {
      const { harness } = await this.open();
      const conversation = await harness.conversation(active.run.agentConversationId as ConversationId, BACKGROUND_CONTEXT);
      const agent = await conversation?.agent(BACKGROUND_CONTEXT);
      return (agent?.callable ?? [])
        .filter((tool) => CODE_AGENT_TOOLS.includes(tool.name))
        .map((tool) => ({
          name: tool.name,
          description: tool.description,
          parameters: JSON.parse(JSON.stringify(tool.parameters ?? {})) as Record<string, unknown>,
        }));
    } catch (error) {
      this.#options.report(error);
      return undefined;
    }
  }

  async #serveAgentTool(held: AgentLease, payload: Record<string, unknown>, signal: AbortSignal): Promise<Response> {
    const headers = { "cache-control": "no-store" };
    const answer = (body: PiAgentToolResponse) => Response.json(body, { headers });
    const tools = async () =>
      await this.#options.agentTools((await this.#agentState()).authority, this.#fileDelivery(held.threadId));
    if (payload.op === "list") {
      const listed: PiRemoteToolSpec[] = (await tools())
        .filter((tool) => !KEEPER_OWN_TOOLS.has(tool.name) && !STELLA_HARNESS_TOOL_NAMES.has(tool.name))
        .map((tool) => ({
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters as unknown as Record<string, unknown>,
        }));
      const agentTools = await this.#codeAgentTools(held.threadId);
      return answer({ ok: true, tools: listed, ...(agentTools ? { agentTools } : {}) });
    }
    const name = typeof payload.name === "string" ? payload.name : "";
    const callId = typeof payload.callId === "string" ? payload.callId : "";
    const args =
      payload.args && typeof payload.args === "object" && !Array.isArray(payload.args)
        ? (payload.args as Record<string, unknown>)
        : {};
    if (payload.op !== "call" || !name || !callId) return answer({ ok: false, error: "Bad request." });
    if (payload.kind === "agent") {
      const bridge = codeAgentToolBridge({ threadId: held.threadId, callId });
      if (!bridge) {
        return answer({ ok: false, error: `${name} runs only during the code call that called it.` });
      }
      return keptAliveAnswer(
        bridge(name, args).then(
          (replied): PiAgentToolResponse => {
            if (replied.isError && /^Tool \S+ is not available/u.test(replied.text)) this.#logMissingTool(name);
            return { ok: true, text: replied.text, isError: replied.isError };
          },
          (error: unknown): PiAgentToolResponse => {
            this.#options.report(error);
            return { ok: false, error: "Your conversation didn't answer." };
          },
        ),
      );
    }
    const tool = (await tools()).find((candidate) => candidate.name === name && !KEEPER_OWN_TOOLS.has(candidate.name));
    if (!tool) {
      this.#logMissingTool(name);
      return answer({ ok: false, error: `${name} is not available here.` });
    }
    const started = Date.now();
    try {
      const result = await tool.execute(`${callId}:${name}:${crypto.randomUUID().slice(0, 8)}`, args, signal);
      this.#options.log("pi_tool_ran", { role: "general", tool: name, callId, ms: Date.now() - started, from: "code", ...toolResultErrorFields(name, result) });
      const content = (result.content ?? []) as Array<{ type: string; text?: string }>;
      const text = content
        .map((part) => (part.type === "text" ? (part.text ?? "") : `[${part.type} omitted]`))
        .join("\n")
        .trim();
      return answer({ ok: true, text: text || "(no output)", isError: result.isError === true });
    } catch (error) {
      this.#options.log("pi_tool_failed", {
        role: "general",
        tool: name,
        callId,
        ms: Date.now() - started,
        from: "code",
        message: error instanceof Error ? error.message : String(error),
      });
      return answer({ ok: true, text: error instanceof Error ? error.message : String(error), isError: true });
    }
  }

  /** An agent can write any text as a tool's name, so only names Stella knows are logged. */
  #logMissingTool(name: string): void {
    const known = CODE_AGENT_TOOLS.includes(name) || STELLA_HARNESS_TOOL_NAMES.has(name) || KEEPER_OWN_TOOLS.has(name);
    this.#options.log("agent_tool_unavailable", { tool: known ? name : "other", source: "runner" });
  }

  #fileDelivery(threadId: string): PiAgentFileDelivery {
    return {
      threadId,
      deliver: async (files) => {
        await this.#noteDeliveredFiles(threadId, { files });
        this.#options.log("pi_agent_media_delivered", { threadId, files: files.length });
      },
    };
  }

  async #noteDeliveredFiles(threadId: string, payload: unknown): Promise<void> {
    const listed = (payload as { files?: unknown } | undefined)?.files;
    if (!Array.isArray(listed)) return;
    const files: PiDeliveredFile[] = [];
    for (const entry of listed) {
      const file = entry as Record<string, unknown> | null;
      if (!file || typeof file.path !== "string") continue;
      files.push({
        path: file.path,
        name: typeof file.name === "string" ? file.name : file.path.split("/").at(-1) || file.path,
        sizeBytes: typeof file.sizeBytes === "number" ? file.sizeBytes : 0,
        contentType: typeof file.contentType === "string" ? file.contentType : "application/octet-stream",
      });
    }
    if (files.length === 0) return;
    const key = deliveredFilesKey(threadId);
    const kept = (await this.#options.storage.get<PiDeliveredFile[]>(key)) ?? [];
    const byPath = new Map(kept.map((file) => [file.path, file]));
    for (const file of files) byPath.set(file.path, file);
    await this.#options.storage.put(key, [...byPath.values()].slice(-50));
  }

  open(): Promise<Opened> {
    if (this.#opening) return this.#opening;
    const opening: Promise<Opened> = (async () => {
      const kept = await this.#options.storage.get<PiAgentState>(PI_AGENT_STATE_KEY);
      for (const [key, agent] of await this.#options.storage.list<ThreadAgent>({ prefix: THREAD_AGENT_PREFIX })) {
        this.#threadAgents.set(key.slice(THREAD_AGENT_PREFIX.length), agent);
      }
      if (kept) this.#state = kept;
      await this.#setModels(kept);
      if (!keepPiTableSnapshots(this.#options.env)) {
        if (dropPiTableSnapshot(this.#options.storage) === "dropped") this.#options.log("pi_tables_copy_dropped", {});
      } else if (snapshotPiTablesBeforeUpgrade(this.#options.storage) === "taken") {
        this.#options.log("pi_tables_kept_before_upgrade", {});
      }
      if (stepBackPiTables(this.#options.storage, CURRENT_SQLITE_SCHEMA_VERSION, LiveDoc.definition.version, ToolTask.definition.version) === "stepped-back") this.#options.log("pi_tables_stepped_back", {});
      const storage = await openDurableObjectSqliteStorage(piStorage(this.#options.storage));
      const handoffAt = parseHandoffTokens(this.#options.env.STELLA_HANDOFF_AT_TOKENS);
      let rootId: ConversationId | undefined;
      const { harness, turnLimits, refreshTools, startAgent, messageAgent, stopAgent, agentStanding, markCatchUp, recheckWaiting, threadHistory } = await openStellaHarness(
        {
          storage,
          settings: cloudHarnessSettings({
            log: this.#options.log,
            sizes: requestSizes(this.#options.storage),
            gatewayPlaces: (id) => this.#gatewayPlaces(id),
          }),
          models: cloudPiModels(this.#models, () => {
            const authority = this.#binding?.authority ?? this.#state?.authority;
            if (authority) this.#prewarmSandbox(authority);
          }, { isAgent: (sessionId) => sessionId !== undefined && this.#runs.has(sessionId), log: this.#options.log }),
          ...(this.#options.simulateSafeguardBlocks ? { simulateSafeguardBlocks: true } : {}),
          ...(handoffAt !== undefined ? { handoffAtTokens: handoffAt } : {}),
          ...(this.#options.erasedSummary ? { erasedSummary: this.#options.erasedSummary } : {}),
          sources: this.#sources(),
          agents: this.#agents(),
          tools: this.#tools(),
          extensions: [
            piAttachedCoding((call, context) => this.#attachedTool(call, context)),
            ...(this.#claudeCode ? [this.#claudeCode.extension(CLAUDE_CODE_SCOPE)] : []),
            this.#agentLog.extension(),
            nextMessageExtension({
              waiting: (conversation) => conversation === rootId && this.#options.userWaiting(),
              arriving: (conversation) => (conversation === rootId ? this.#options.userArriving() : undefined),
              cut: async (conversation) => {
                if (conversation === rootId) await this.#options.userCut();
              },
              log: (event, fields) => this.#options.log(event, fields),
            }),
            ...(this.#options.images ? [conversationImagesExtension(this.#options.images, this.#options.storage)] : []),
          ],
          turnLimits: {
            ...(this.#claudeCode ? { engines: [this.#claudeCode] } : {}),
            watches: (provider) => provider !== CLAUDE_CODE_PROVIDER_ID,
          },
          onReport: this.#options.report,
        },
        BACKGROUND_CONTEXT,
      );
      this.#harnessRef = harness;
      // A storage error fails the pi session for good (pi-durable 1.2): the next use opens it again from storage,
      // and clients attach to the new one.
      void harness.closed.then((end) => {
        if (end.kind !== "failed" || this.#opening !== opening) return;
        this.#opening = undefined;
        this.#clientStream = undefined;
        this.#options.report(new Error("The conversation's pi session failed; it opens again.", { cause: end.error }));
      });
      const root = await harness.root(BACKGROUND_CONTEXT);
      turnLimits.bind(harness, root);
      rootId = root.id;
      const { contextStartSeq } = await this.#options.journalStart();
      if (await alignJournalContext(harness, root, contextStartSeq, BACKGROUND_CONTEXT)) {
        this.#options.log("pi_root_context_aligned", {});
      }
      const rootSession = await this.#providerSession(harness, root.id, BACKGROUND_CONTEXT);
      await this.#sweepLeases().catch((error: unknown) => this.#options.report(error));
      harness.resume();
      return {
        harness,
        root,
        rootSession,
        refreshTools,
        agents: { startAgent, messageAgent, stopAgent, agentStanding, markCatchUp, recheckWaiting, threadHistory },
      };
    })().catch((error: unknown) => {
      if (this.#opening === opening) this.#opening = undefined;
      throw error;
    });
    this.#opening = opening;
    return opening;
  }

  async bind(binding: PiTurnBinding): Promise<() => void> {
    const offered = (tools: readonly CloudCodeSourceAgentTool[]) =>
      tools.filter((tool) => !STELLA_HARNESS_TOOL_NAMES.has(tool.name)).map(toolSpec);
    const tools = offered(await this.#turnToolsFor(binding));
    const agentTools = offered(await this.#options.agentTools(binding.authority));
    const state: PiAgentState = {
      version: 1,
      authority: binding.authority,
      models: binding.stellaModels ? [binding.stellaModels.model, binding.stellaModels.agentModel] : [],
      ...(binding.sources.skillsCatalog ? { skillsCatalog: binding.sources.skillsCatalog } : {}),
      executionContext: binding.sources.executionContext,
      tools,
      agentTools,
      ...(binding.sources.locale ? { locale: binding.sources.locale } : {}),
      ...(binding.sources.standing ? { standing: binding.sources.standing } : {}),
      ...(binding.sources.memory.enabled ? { memoryEnabled: true as const } : {}),
      lastTurnId: binding.turnId,
    };
    if (JSON.stringify(state) !== JSON.stringify(this.#state)) {
      await this.#options.storage.put(PI_AGENT_STATE_KEY, state);
      this.#state = state;
    }
    await this.#setModels(state);
    (await this.#opening?.catch(() => undefined))?.refreshTools();
    this.#memoryEnabled = binding.sources.memory.enabled;
    this.#binding = binding;
    this.#notify("root");
    return () => {
      if (this.#binding === binding) this.#binding = undefined;
    };
  }

  async configureRoot(binding: PiTurnBinding, context: Context): Promise<void> {
    const { harness, root } = await this.open();
    const agent = await root.agent(context);
    const model = this.#rootModel(binding.authority.execution);
    const adopt = () => root.configure({ ...orchestratorAgent(model), thinkingLevel: binding.thinkingLevel }, context);
    if (agent.model && !sameBaseModel(agent.model, model)) {
      const window = this.#windowOf(model);
      const handover = { from: `${agent.model.provider}/${agent.model.modelId}`, to: `${model.provider}/${model.modelId}` };
      const fit = await fitForHandover({
        harness,
        conversation: root,
        window,
        context,
        adopt,
        report: (error) => this.#options.report(error),
        compacting: (state) => this.#options.log("pi_handover", { ...handover, fit: "compacting", ...state }),
      }).catch((error: unknown) => this.#options.report(error));
      if (fit) this.#options.log("pi_handover", { ...handover, ...fit });
    }
    if (
      offersAgentTools(agent) ||
      agent.model?.provider !== model.provider ||
      agent.model?.modelId !== model.modelId ||
      agent.thinkingLevel !== binding.thinkingLevel
    ) {
      await adopt();
    }
  }

  async busy(context: Context): Promise<boolean> {
    const { harness } = await this.open();
    const inspection = await harness.inspect(context);
    return inspection.tasks.length > 0 || inspection.submissions.length > 0;
  }

  async scheduledAgent(
    request: { threadId: string; description?: string; model?: string },
    prompt: string,
    turnId: string,
    context: Context,
  ): Promise<void> {
    const { root, agents } = await this.open();
    await root.submit(
      {
        type: "write",
        requestId: `turn:${turnId}`,
        entry: { kind: "stella.agent-op", data: { op: "start", threadId: request.threadId } },
      },
      context,
    );
    await agents.startAgent(
      {
        key: `schedule:${request.threadId}`,
        description: request.description ?? request.threadId,
        prompt,
        threadId: request.threadId,
        scheduled: true,
        ...(request.model ? { requestedModel: request.model } : {}),
      },
      context,
    );
  }

  async threadAttempt(
    attempt: {
      threadId: string;
      description: string;
      attemptGeneration: number;
      lineage: AgentLineage;
      workspace?: import("@stella/contracts/turn-plane/turn-start").AgentWorkspaceSize;
      scheduled?: true;
      authority: PiAuthority;
      model?: StellaModelSpec;
      executionContext: ExecutionContextSnapshot;
    },
    prompt: string,
    context: Context,
  ): Promise<void> {
    const { harness, root, agents, refreshTools } = await this.open();
    if (attempt.workspace) {
      await raiseAgentContainerSize(
        this.#options.storage,
        piAgentContainerSizeKeys(attempt.threadId),
        initialInstanceSize({ workspace: attempt.workspace, env: this.#options.env }),
      );
    }
    if (!this.#threadAgents.has(attempt.threadId)) {
      const agent: ThreadAgent = {
        authority: attempt.authority,
        ...(attempt.model ? { model: attempt.model } : {}),
      };
      await this.#options.storage.put(`${THREAD_AGENT_PREFIX}${attempt.threadId}`, agent);
      this.#threadAgents.set(attempt.threadId, agent);
    }
    this.#state ??= await this.#options.storage.get<PiAgentState>(PI_AGENT_STATE_KEY);
    const offered = await this.#options.agentTools(attempt.authority);
    const agentTools = offered.filter((tool) => !STELLA_HARNESS_TOOL_NAMES.has(tool.name)).map(toolSpec);
    if (!this.#state) {
      const state: PiAgentState = {
        version: 1,
        authority: attempt.authority,
        models: [],
        executionContext: attempt.executionContext,
        agentTools,
      };
      await this.#options.storage.put(PI_AGENT_STATE_KEY, state);
      this.#state = state;
      refreshTools();
    } else if (JSON.stringify(agentTools) !== JSON.stringify(this.#state.agentTools)) {
      const state: PiAgentState = { ...this.#state, agentTools };
      await this.#options.storage.put(PI_AGENT_STATE_KEY, state);
      this.#state = state;
      refreshTools();
    }
    await this.#setModels(this.#state);
    const key = threadCallKey(attempt.threadId, attempt.attemptGeneration);
    const state = await harness.snapshot(StellaAgentsDoc, root.id, context);
    if (state?.calls[`host:${key}`] || state?.calls[`user:${key}`]) return;
    const known = state?.agents[attempt.threadId];
    if (known && !known.remote) {
      await agents.markCatchUp(attempt.threadId, context);
      await agents.messageAgent(
        { key, threadId: attempt.threadId, message: prompt, fromOrchestrator: true },
        context,
      );
      return;
    }
    const hostedConversationId = this.#threadAgents.get(attempt.threadId)?.conversationId ?? known?.hostedConversationId;
    if (known && !(attempt.attemptGeneration === 1 && known.engine === THREAD_AGENT_ENGINE && hostedConversationId === undefined)) {
      if (hostedConversationId === undefined) {
        throw new Error(`${attempt.threadId} runs in its own container, not as an agent thread here.`);
      }
      await agents.messageAgent(
        { key, threadId: attempt.threadId, message: prompt, fromOrchestrator: true, hostedConversationId },
        context,
      );
      return;
    }
    await agents.startAgent(
      {
        key,
        description: attempt.description,
        prompt,
        threadId: attempt.threadId,
        catchUp: true,
        origin: { agentThread: true },
        lineage: attempt.lineage,
        ...(attempt.scheduled ? { scheduled: true as const } : {}),
        model: this.#threadModel(attempt.authority.execution, attempt.model),
        thinkingLevel: thinkingLevelFor(attempt.authority.execution.reasoningEffort),
      },
      context,
    );
    const started = (await harness.snapshot(StellaAgentsDoc, root.id, context))?.agents[attempt.threadId];
    const hosted = this.#threadAgents.get(attempt.threadId);
    const conversationId = started?.hostedConversationId ?? started?.conversationId;
    if (conversationId !== undefined && conversationId >= 0 && hosted && hosted.conversationId !== conversationId) {
      const next: ThreadAgent = { ...hosted, conversationId };
      await this.#options.storage.put(`${THREAD_AGENT_PREFIX}${attempt.threadId}`, next);
      this.#threadAgents.set(attempt.threadId, next);
    }
  }

  #threadModel(execution: PiExecution, model: StellaModelSpec | undefined) {
    if (execution.engine === "chatgpt") return { provider: CHATGPT_PROVIDER_ID, modelId: fastModeModel(execution.model, execution.fastMode) };
    if (execution.engine === "provider") return { provider: execution.provider, modelId: execution.model };
    if (execution.engine === "anthropic") throw new Error("A Claude Code agent thread runs in a container of its own.");
    if (!model) throw new Error("An agent on Stella's models needs its model.");
    return stellaModelRef("general", model.alias);
  }

  async #runAuthority(run: AgentRun, context: Context): Promise<PiAuthority> {
    const { harness, root } = await this.open();
    const inherited = (authority: PiAuthority): PiAuthority => ({ ...authority, execution: defaultAgentExecution(authority.execution) });
    let threadId: string | undefined = run.threadId;
    let conversationId: ConversationId | undefined = run.agentConversationId;
    while (threadId !== undefined) {
      const owned = this.#threadAgents.get(threadId);
      if (owned) return threadId === run.threadId ? owned.authority : inherited(owned.authority);
      const parent = conversationId
        ? (await harness.snapshot(StellaAgentDoc, conversationId, context))?.parentConversationId
        : undefined;
      if (!parent || parent === root.id) break;
      conversationId = parent as ConversationId;
      threadId = (await harness.snapshot(StellaAgentDoc, conversationId, context))?.threadId;
    }
    return inherited((await this.#agentState()).authority);
  }

  /** The gateway pins a run to its capability's model, so an agent started on another Stella model needs one for its own. */
  async #onAgentModel(authority: PiAuthority, run: AgentRun, context: Context): Promise<PiAuthority> {
    const { execution } = authority;
    if (execution.engine !== "stella") return { ...authority };
    const { harness } = await this.open();
    const agent = await harness.snapshot(AgentDoc, run.agentConversationId, context);
    const alias = agent?.model?.provider === STELLA_PROVIDER_ID ? parseStellaModelId(agent.model.modelId)?.alias : undefined;
    if (!alias || alias === execution.model) return { ...authority };
    return { ...authority, execution: { ...execution, model: alias, reasoningEffort: agent?.thinkingLevel ? normalizeReasoningEffortLevel(agent.thinkingLevel) : execution.reasoningEffort } };
  }

  async #hostedConversation(threadId: string, context: Context): Promise<number | undefined> {
    const hosted = this.#threadAgents.get(threadId);
    if (!hosted) return undefined;
    if (hosted.conversationId !== undefined) return hosted.conversationId;
    const { harness, root } = await this.open();
    const record = (await harness.snapshot(StellaAgentsDoc, root.id, context))?.agents[threadId];
    if (record?.hostedConversationId !== undefined) return record.hostedConversationId;
    if (record?.remote) {
      throw new Error(`${threadId} runs as an agent thread here, but its conversation here isn't known.`);
    }
    return undefined;
  }

  async steerThreadAgent(
    args: { threadId: string; attemptGeneration: number; messageId: string; text: string },
    context: Context,
  ): Promise<void> {
    const { agents } = await this.open();
    const hostedConversationId = await this.#hostedConversation(args.threadId, context);
    if (
      isScheduleGoneText(args.text) &&
      (await agents.agentStanding(args.threadId, context, hostedConversationId))?.status !== "waiting"
    ) {
      return;
    }
    const report = parseAgentReportId(args.messageId);
    await agents.messageAgent(
      {
        key: `${threadCallKey(args.threadId, args.attemptGeneration)}:steer:${args.messageId}`,
        threadId: args.threadId,
        message: args.text,
        fromOrchestrator: true,
        ...(report ? { report: true as const, reportFrom: report.threadId } : {}),
        ...(hostedConversationId !== undefined ? { hostedConversationId } : {}),
      },
      context,
    );
  }

  async runningAgents(context: Context): Promise<AgentActivityEntry[]> {
    const { harness, root } = await this.open();
    const state = await harness.snapshot(StellaAgentsDoc, root.id, context);
    const attempts = new Map<string, number>();
    for (const call of Object.values(state?.calls ?? {})) attempts.set(call.threadId, (attempts.get(call.threadId) ?? 0) + 1);
    const admitted = new Map<number, ActiveRun>();
    for (const runs of this.#runs.values()) {
      for (const active of runs) admitted.set(active.run.agentConversationId, active);
    }
    const running: AgentActivityEntry[] = [];
    for (const [threadId, agent] of Object.entries(state?.agents ?? {})) {
      if (agent.remote || agent.origin) continue;
      const conversationId = agent.conversationId as ConversationId;
      const active = admitted.get(conversationId);
      if (!active && this.#idleAgents.has(conversationId)) continue;
      if (!active && (await harness.snapshot(LiveDoc, conversationId, context))?.run === undefined) {
        // A run that begins later takes it off again (beginAgentRun).
        this.#idleAgents.add(conversationId);
        continue;
      }
      const first = active
        ? undefined
        : await harness.commit(async (tx) => (await tx.scanEntries({ conversationId, order: "ascending" }, 1)).items[0], context);
      const startedAt = active?.startedAt ?? (first?.model?.[0] as { timestamp?: number } | undefined)?.timestamp ?? Date.now();
      running.push({
        agentId: threadId,
        title: agent.description,
        agentType: "general",
        status: "running",
        createdAtMs: startedAt,
        updatedAtMs: startedAt,
        attemptGeneration: Math.max(1, attempts.get(threadId) ?? 0),
      });
    }
    return running;
  }

  async runningAgentTree(context: Context): Promise<Array<{ threadId: string; conversationId: ConversationId; depth: number }>> {
    const { harness, root } = await this.open();
    const found: Array<{ threadId: string; conversationId: ConversationId; depth: number }> = [];
    const visit = async (conversationId: ConversationId, depth: number): Promise<void> => {
      if (depth > 6) return;
      const state = await harness.snapshot(StellaAgentsDoc, conversationId, context);
      for (const [threadId, agent] of Object.entries(state?.agents ?? {})) {
        if (agent.remote) continue;
        const child = agent.conversationId as ConversationId;
        await visit(child, depth + 1);
        if ((await harness.snapshot(LiveDoc, child, context))?.run !== undefined) {
          found.push({ threadId, conversationId: child, depth: depth + 1 });
        }
      }
    };
    await visit(root.id, 0);
    return found.sort((a, b) => b.depth - a.depth);
  }

  async abortAgentConversation(conversationId: ConversationId, context: Context): Promise<void> {
    const { harness } = await this.open();
    await (await harness.conversation(conversationId, context))?.abort(context);
  }

  async stopThreadAgent(threadId: string, context: Context): Promise<AgentSubtreeStop | undefined> {
    const { agents } = await this.open();
    const hostedConversationId = await this.#hostedConversation(threadId, context);
    const stopped = agents.stopAgent(threadId, context, undefined, hostedConversationId);
    stopped.catch((error: unknown) => this.#options.report(error));
    return await Promise.race([
      stopped.then((stop) => (stop && "here" in stop.root ? stop : undefined)),
      waitFor(ORIGIN_STOP_HOLD_MS).then(() => undefined),
    ]);
  }

  async controlHarnessAgent(
    input: {
      ownerId: string;
      ownerGeneration: string;
      threadId: string;
      commandId: string;
      kind: "message" | "stop";
      text?: string;
    },
    context: Context,
  ): Promise<"steered" | "resumed" | "stopped" | "pending" | "not_running" | "not_found"> {
    const kept = this.#state ?? (await this.#options.storage.get<PiAgentState>(PI_AGENT_STATE_KEY));
    if (!kept || kept.authority.ownerId !== input.ownerId || kept.authority.ownerGeneration !== input.ownerGeneration) {
      return "not_found";
    }
    const { agents } = await this.open();
    const hostedConversationId = await this.#hostedConversation(input.threadId, context);
    const standing = await agents.agentStanding(input.threadId, context, hostedConversationId);
    if (!standing) return "not_found";
    const running = standing.status === "running";
    if (input.kind === "stop") {
      if (!running) return "not_running";
      return (await this.stopThreadAgent(input.threadId, context)) ? "stopped" : "pending";
    }
    if (isScheduleGoneText(input.text ?? "") && standing.status !== "waiting") return running ? "steered" : "resumed";
    await agents.messageAgent(
      {
        key: `control:${input.commandId}`,
        threadId: input.threadId,
        message: input.text ?? "",
        fromOrchestrator: true,
        ...(hostedConversationId !== undefined ? { hostedConversationId } : {}),
      },
      context,
    );
    return running ? "steered" : "resumed";
  }

  async recheckWaiting(threadId: string, context: Context): Promise<"told" | "live" | "unknown" | "not_waiting"> {
    const { agents } = await this.open();
    return await agents.recheckWaiting(threadId, context, await this.#hostedConversation(threadId, context));
  }

  async threadAgentRunning(threadId: string, context: Context): Promise<boolean> {
    const { agents } = await this.open();
    return (await agents.agentStanding(threadId, context, await this.#hostedConversation(threadId, context)))?.status === "running";
  }

  async harnessAgentAttemptState(
    input: { ownerId: string; ownerGeneration: string; threadId: string; attemptGeneration: number },
    context: Context,
  ): Promise<import("./cloud-agent-dispatch.js").CloudAgentAttemptState> {
    const kept = this.#state ?? (await this.#options.storage.get<PiAgentState>(PI_AGENT_STATE_KEY));
    if (!kept || kept.authority.ownerId !== input.ownerId || kept.authority.ownerGeneration !== input.ownerGeneration) {
      return "gone";
    }
    const { agents } = await this.open();
    const standing = await agents.agentStanding(input.threadId, context, await this.#hostedConversation(input.threadId, context));
    if (!standing) return "gone";
    // First, whatever the counts say: a message the agent only read, such as Stella's answer to its question, counts
    // here and starts no attempt in the account.
    if (standing.status === "running") return "running";
    if (standing.attempt > input.attemptGeneration) return "gone";
    const ended = standing.agentStatus;
    return ended === "completed" || ended === "failed" || ended === "canceled"
      ? { ended, text: standing.lastText ?? "" }
      : "finishing";
  }

  async #threadAttemptOf(requestId: string, context: Context): Promise<number | undefined> {
    const reporter = Number(/^agent-report:(\d+)$/.exec(requestId)?.[1]);
    if (!Number.isSafeInteger(reporter)) return undefined;
    const { harness, root } = await this.open();
    const calls = (await harness.snapshot(StellaAgentsDoc, root.id, context))?.calls ?? {};
    for (const [key, call] of Object.entries(calls)) {
      if (Number(call.reporter) !== reporter) continue;
      const attempt = /^(?:host|user):thread:[^:]+:(\d+)(?::|$)/.exec(key)?.[1];
      return attempt === undefined ? undefined : Number(attempt);
    }
    return undefined;
  }

  async importJournal(
    read: (afterSeq: number) => Promise<{ records: readonly JournalRecordLike[]; complete: boolean }>,
    currentTurnId: string,
    context: Context,
  ): Promise<number> {
    const { harness, root } = await this.open();
    if (!this.#erasedOmitted) {
      const omitted = await omitErasedMessages(root, context);
      this.#erasedOmitted = true;
      if (omitted > 0) this.#options.log("pi_erased_messages_omitted", { entries: omitted });
    }
    const state = await harness.snapshot(JournalSyncDoc, root.id, context);
    const start = await journalImportAfter(state, () => this.#options.journalStart());
    const model = start.seed ? (await root.agent(context)).model : undefined;
    const window = model ? this.#windowOf(model) : 0;
    let after = start.after;
    let written = 0;
    const ran = new Map<string, boolean>();
    for (;;) {
      const page = await read(after);
      let messages: JournalMessage[] = [];
      for (const record of page.records) {
        const safeguard = record.kind === "card" ? parseSafeguardCard(record.card) : null;
        if (safeguard) {
          written += await importJournal(harness, root, messages, record.seq - 1, context, start.seed);
          messages = [];
          await this.#applySafeguardCard(harness, root, safeguard, record.seq, context);
          continue;
        }
        const reminder = record.kind === "card" ? parseReminderCard(record.card) : null;
        if (reminder) {
          messages.push({
            seq: record.seq,
            turnId: record.turnId,
            role: "assistant",
            hidden: false,
            message: reminderAssistantMessage(reminder, record.createdAtMs ?? Date.now()) as JournalMessage["message"],
          });
          continue;
        }
        const welcome = record.kind === "card" ? parseWelcomeCard(record.card) : null;
        if (welcome) {
          messages.push({
            seq: record.seq,
            turnId: record.turnId,
            role: "assistant",
            hidden: false,
            message: welcomeAssistantMessage(
              record.createdAtMs ?? Date.now(),
              welcomeMarkOf(welcome),
            ) as JournalMessage["message"],
          });
          continue;
        }
        const viewCard = record.kind === "card" ? parseViewCard(record.card) : null;
        if (viewCard?.restoredFrom !== undefined) {
          messages.push({
            seq: record.seq,
            turnId: record.turnId,
            role: "assistant",
            hidden: false,
            message: viewRestoreAssistantMessage(viewCard, record.createdAtMs ?? Date.now()) as JournalMessage["message"],
          });
          continue;
        }
        if (record.kind !== "message" || !record.role || record.turnId === currentTurnId) continue;
        let own = ran.get(record.turnId);
        if (own === undefined) {
          own = Boolean(await root.commit((tx) => tx.submissionByRequest(root.id, `turn:${record.turnId}`), context));
          ran.set(record.turnId, own);
        }
        const stored = withOriginalImageRefs(record.payload as JournalMessage["message"] | null);
        if (own || !stored || typeof stored !== "object" || stored.role !== record.role) continue;
        const message = start.seed ? withPictureRoom(stored, window) : stored;
        messages.push({ seq: record.seq, turnId: record.turnId, role: record.role, hidden: record.hidden === true, message });
      }
      const through: number = page.records.at(-1)?.seq ?? after;
      written += await importJournal(harness, root, messages, through, context, start.seed);
      if (page.complete || through <= after) {
        await this.#adoptCheckpoint(harness, root, context);
        if (written > 0) await this.#capCatchUp(root, start.after, context);
        return through;
      }
      after = through;
    }
  }

  async #applySafeguardCard(
    harness: Harness,
    root: Conversation,
    card: SafeguardCard,
    seq: number,
    context: Context,
  ): Promise<void> {
    if (card.state === "cleared") {
      await clearContext(harness, root, { requestId: card.requestId, journalCheckpoint: seq }, context);
      return;
    }
    if (card.state !== "removed") return;
    const ownPrompts: EntryId[] = [];
    for (const turnId of card.turnIds) {
      const submission = await root.commit((tx) => tx.submissionByRequest(root.id, `turn:${turnId}`), context);
      if (submission?.entry !== undefined) ownPrompts.push(submission.entry);
    }
    const targets = await entriesOfJournalSpan(
      harness,
      root,
      { fromSeq: card.fromSeq, toSeq: card.toSeq, ownPrompts },
      context,
    );
    await removeFromContext(harness, root, { requestId: card.requestId, targets }, context);
    this.#options.log("pi_safeguard_removed", { seq, entries: targets.length });
  }

  async safeguardBlock(execution: PiExecution, context: Context): Promise<SafeguardBlockInfo | undefined> {
    const { harness, root } = await this.open();
    const blocked = await harness.commit(async (tx) => {
      const page = await tx.scanEntries({ conversationId: root.id, order: "descending" }, 16);
      for (const entry of page.items) {
        const message = entry.model?.[0];
        if (entry.kind === AssistantEntry.kind && message?.role === "assistant") {
          return isSafeguardBlock(message) ? message : undefined;
        }
        if (message?.role === "user") return undefined;
      }
      return undefined;
    }, context);
    return blocked ? this.safeguardInfo(execution, blocked.responseModel, blocked.model) : undefined;
  }

  safeguardInfo(execution: PiExecution, ...models: Array<string | undefined>): SafeguardBlockInfo {
    const model = safeguardModelLabel(...models, execution.model);
    const anthropicOpus = () =>
      this.#models
        .getModels("anthropic")
        .map((candidate) => candidate.id)
        .filter((id) => /^claude-opus-/.test(id))
        .sort()
        .at(-1);
    const switchTo = isOpusModel(...models, execution.model)
      ? undefined
      : execution.engine === "anthropic"
        ? { pick: "claude/opus", label: "Opus" }
        : execution.engine === "provider" && execution.provider === "anthropic" && anthropicOpus()
          ? { pick: `anthropic/${anthropicOpus()}`, label: safeguardModelLabel(anthropicOpus()) ?? "Opus" }
          : undefined;
    return { ...(model ? { model } : {}), ...(switchTo ? { switchTo } : {}) };
  }

  async #capCatchUp(root: Conversation, after: number, context: Context): Promise<void> {
    try {
      const erased = (await this.#options.erased?.()) === true;
      const model = (await root.agent(context)).model;
      const capped = await capCatchUp({ conversation: root, erased, after, window: model ? this.#windowOf(model) : 0, context });
      if (capped) this.#options.log("catch_up_capped", { ...capped, erased });
    } catch (error) {
      this.#options.report(error);
    }
  }

  #windowOf(model: { provider: string; modelId: string }): number {
    return model.provider === CLAUDE_CODE_PROVIDER_ID
      ? (this.#claudeCode?.handoverWindow(model.modelId, "orchestrator") ?? 0)
      : (this.#models.getModel(model.provider, model.modelId)?.contextWindow ?? 0);
  }

  async #adoptCheckpoint(harness: Harness, root: Conversation, context: Context): Promise<void> {
    try {
      const { checkpoint } = await this.#options.journalStart();
      if (!checkpoint) return;
      if (await adoptJournalCheckpoint(harness, root, checkpoint, context)) {
        this.#options.log("pi_root_checkpoint_adopted", { throughSeq: checkpoint.throughSeq });
      }
    } catch (error) {
      this.#options.report(error);
    }
  }

  async publishCheckpoint(
    ownTurnIds: () => readonly string[],
    store: (summary: string, firstKept: JournalCheckpointFirstKept) => Promise<number | undefined>,
    context: Context,
  ): Promise<void> {
    const { harness, root } = await this.open();
    const pending = await checkpointToPublish(
      harness,
      root,
      async (prompt) => {
        for (const turnId of ownTurnIds()) {
          const submission = await root.commit((tx) => tx.submissionByRequest(root.id, `turn:${turnId}`), context);
          if (submission?.entry === prompt.id) return { turnId };
        }
        return undefined;
      },
      context,
    );
    // A computer drops its own summary for one that reaches further, and it knows more than the cloud's start does.
    if (!pending || isStandInSummary(pending.summary) || (pending.catchUp && !(await this.#options.erased?.()))) return;
    await store(pending.summary, pending.firstKept);
    await noteCheckpointPublished(harness, root, pending.markerId, context);
  }

  async follow(
    afterEntryId: number,
    onEntry: (entry: EntryRecord) => void,
    context: Context,
    onTool?: (tool: PiToolActivity) => void,
  ): Promise<{ stop(): Promise<unknown> }> {
    const { root } = await this.open();
    let last = afterEntryId;
    const take = (entry: EntryRecord) => {
      if (entry.id <= last) return;
      last = entry.id;
      onEntry(entry);
    };
    let announced: { callId: string; activity: string } | undefined;
    const toolSlots = (view: { docs: Readonly<Record<string, unknown>> }) =>
      ((view.docs["pi.live"] as { tools?: Array<{ callId: string; name: string; status: string; entry?: number }> } | undefined)
        ?.tools ?? []);
    const stream = await onConversationChange(
      root,
      context,
      (before, after) => {
        const slotsBefore = new Map(toolSlots(before).map((slot) => [slot.callId, slot]));
        const slots = toolSlots(after);
        for (const slot of slots) {
          if (slot.status === "running" && slotsBefore.get(slot.callId)?.status !== "running") {
            onTool?.({ toolCallId: slot.callId, name: slot.name, phase: "start", args: toolCallArguments(after.entries, slot.callId) });
          }
        }
        const writing = callBeingWritten(after);
        if (writing && !slots.some((slot) => slot.callId === writing.id)) {
          const activity = workingToolName(writing.name, writing.arguments);
          if (announced?.callId !== writing.id || announced.activity !== activity) {
            announced = { callId: writing.id, activity };
            onTool?.({ toolCallId: writing.id, name: writing.name, phase: "start", args: writing.arguments, writing: true });
          }
        }
        const added = appendedEntries(before, after);
        const ended = (callId: string, name: string, entryId: number | undefined) => {
          const result = after.entries.find((entry) => entry.id === entryId)?.model?.[0] as
            | { role?: string; isError?: boolean }
            | undefined;
          onTool?.({ toolCallId: callId, name, phase: "end", isError: result?.role === "toolResult" && result.isError === true });
        };
        for (const previous of slotsBefore.values()) {
          if (previous.status === "done") continue;
          const slot = slots.find((candidate) => candidate.callId === previous.callId);
          if (slot?.status === "done") ended(previous.callId, previous.name, slot.entry);
          else if (slot === undefined) ended(previous.callId, previous.name, resultEntryFor(added, previous.callId)?.id);
        }
        for (const entry of added) take(entry);
      },
      { from: (afterEntryId + 1) as EntryId },
    );
    const first = stream.view;
    if (first.before !== undefined && first.before > afterEntryId) {
      let cursor: Parameters<typeof root.entries>[2];
      do {
        const page = await root.entries(
          { minEntryId: (afterEntryId + 1) as EntryId, maxEntryId: first.before, order: "ascending" },
          CLIENT_HISTORY_PAGE,
          cursor,
          context,
        );
        for (const entry of page.items) take(entry);
        cursor = page.next;
      } while (cursor !== undefined);
    }
    for (const entry of first.entries) take(entry);
    return stream;
  }

  async answer(settled: SettledSubmissionRecord, context: Context): Promise<string> {
    if (settled.status !== "done" || settled.type !== "input") return "";
    const { root } = await this.open();
    const answer = await root.commit((tx) => tx.entry(AssistantEntry, settled.answer), context);
    const message = answer?.model?.[0];
    return message?.role === "assistant" && message.stopReason === "toolUse" ? "" : assistantText(answer);
  }

  async watchForClients(
    onEvents: (events: PiChatEvent[]) => void,
    context: Context,
  ): Promise<{ snapshot: unknown; hasOlder: boolean }> {
    const { harness, root } = await this.open();
    const previous = this.#clientStream;
    const stream = await watchConversationEvents(harness, root, context);
    this.#clientStream = stream;
    const [snapshot] = piEventsForClients([stream.snapshot]) as [Extract<PiChatEvent, { type: "snapshot" }>];
    if (previous) onEvents([snapshot]);
    stream.start(async (events) => {
      if (this.#clientStream === stream) onEvents(piEventsForClients(events));
    });
    await previous?.stop().catch(() => undefined);
    const page = await root.entries({}, CLIENT_HISTORY_PAGE, undefined, context);
    const history = [...page.items].reverse() as unknown as PiEntry[];
    const { entries, trimmed } = piEntriesForClients(
      mergePiEntries(history, snapshot.entries),
      CLIENT_FRAME_BYTES,
    );
    const oldest = page.items.at(-1)?.id;
    const archived =
      page.next === undefined && (this.#options.archivedEntries?.has(root.id, oldest) ?? false);
    return { snapshot: { ...snapshot, entries }, hasOlder: page.next !== undefined || trimmed || archived };
  }

  get watchingForClients(): boolean {
    return this.#clientStream !== undefined;
  }

  async stopWatchingForClients(): Promise<void> {
    const stream = this.#clientStream;
    this.#clientStream = undefined;
    await stream?.stop().catch(() => undefined);
  }

  async olderForClients(beforeEntryId: number, context: Context): Promise<{ entries: PiEntry[]; hasOlder: boolean }> {
    const { root } = await this.open();
    const page = await root.entries(
      { maxEntryId: (beforeEntryId - 1) as EntryId },
      CLIENT_HISTORY_PAGE,
      undefined,
      context,
    );
    let items = [...page.items].reverse() as unknown as PiEntry[];
    let hasOlder = page.next !== undefined;
    const archive = this.#options.archivedEntries;
    if (!hasOlder && archive && items.length < CLIENT_HISTORY_PAGE) {
      const below = Math.min(beforeEntryId, page.items.at(-1)?.id ?? beforeEntryId);
      const older = await archive.read(root.id, { beforeId: below, limit: CLIENT_HISTORY_PAGE - items.length });
      items = [...(older.entries.map((entry) => entry.record) as unknown as PiEntry[]), ...items];
      hasOlder = older.hasOlder;
    }
    const { entries, trimmed } = piEntriesForClients(items, CLIENT_FRAME_BYTES);
    return { entries, hasOlder: hasOlder || trimmed };
  }

  /** Lets go of the harness for another runtime to open, as after a restart: tasks go on, and their cards stay. */
  async close(): Promise<void> {
    this.#reopening = true;
    await this.#shut();
  }

  async #shut(): Promise<void> {
    const opening = this.#opening;
    this.#opening = undefined;
    const opened = await opening?.catch(() => undefined);
    await opened?.harness.close(BACKGROUND_CONTEXT);
  }

  async discard(): Promise<number> {
    const runs = [...this.#runs.values()].flat();
    this.#runs.clear();
    for (const ending of this.#ending.values()) ending.resolve();
    this.#ending.clear();
    const leases = [...this.#leases.keys()];
    const guards = [...this.#guards.values()];
    this.#guards.clear();
    await this.#shut();
    const authority = this.#state?.authority;
    await Promise.all(
      leases.map((agentConversationId) =>
        this.#endLease(agentConversationId, { aborted: true }).catch((error: unknown) => this.#options.report(error)),
      ),
    );
    await Promise.all(
      guards.map(async (held) => {
        const opened = await held.opening?.guard.catch(() => undefined);
        for (const guard of new Set([held.guard, opened])) {
          await guard?.release().catch((error: unknown) => this.#options.report(error));
        }
      }),
    );
    await Promise.all(
      runs.map(async (active) => {
        if (authority) {
          await this.#gate(authority)
            .release({ turnId: active.turnId })
            .catch((error: unknown) => this.#options.report(error));
        }
      }),
    );
    return runs.length;
  }
}

const conversationImagesExtension = (images: ConversationImages, storage: DurableObjectStorage) =>
  defineExtension({
    name: "stella-conversation-images",
    hooks: [
      hook(ToolTask, {
        afterTool: async (_call, result) => {
          const output = result.output && await images.storeContent(result.output);
          const details = result.details === undefined ? undefined : await projectPiDetails(piDatabase(storage), result.details);
          if (output === result.output && details === result.details) return undefined;
          return { ...result, ...(output ? { output: [...output] } : {}), ...(details !== undefined ? { details } : {}) };
        },
      }),
    ],
  });
