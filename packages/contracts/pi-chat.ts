import { executionMismatchText, modelUnavailableNotice, sessionUnavailableNotice } from "./gateway/model-unavailable.js";
import type { InstallGuide } from "./install-source.js";
import type { AgentStatus } from "./agent-status.js";
import type { AnswerEngine } from "./telemetry/answer-engine.js";
import type { LocalAgentPause } from "./agent-pause.js";
import type { ChatContext } from "./index.js";
import type { CurrentToolCall } from "./long-tool-call.js";
import { parseAgentReportEnvelope, type AgentReportEnvelope } from "./agent-wake-prompt.js";
import { drivePathFromSignedDriveUrl } from "./attachment-content-type.js";
import { isSafeguardBlock, SAFEGUARD_TERMINAL_NOTICE, type SafeguardAction, type SafeguardNotice } from "./safeguard-block.js";
import { stellaUsageLimitText } from "./stella-usage-limit.js";
import { workingToolName } from "./working-status.js";
import { pastedTextsInContext } from "./pasted-text.js";

export type PiPartMarks = {
  hidden?: true;
  display?: PiUserDisplay;
  clientMsgId?: string;
  seq?: number;
  source?: "schedule";
  agentReport?: AgentReportEnvelope;
  sentAfterEntry?: number;
  /** The stored picture this one is a smaller copy of (`stella-r2-image:…`). */
  original?: string;
};

export type PiUserDisplay = {
  attachments?: Array<{
    kind: "image" | "file";
    name?: string;
    mimeType?: string;
    size?: number;
    url?: string;
    path?: string;
    drivePath?: string;
    spilled?: true;
  }>;
  context?: Record<string, unknown>;
};

export type PiContentBlock =
  | { type: "text"; text: string; stella?: PiPartMarks }
  | { type: "thinking"; thinking: string }
  | { type: "image"; data: string; mimeType: string; stella?: PiPartMarks }
  | { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> };

export type PiUserPart = Extract<PiContentBlock, { type: "text" } | { type: "image" }>;

export type PiVoiceMarks = { source?: "voice"; voiceSession?: { durationMs: number } };

export type PiUserMessage = {
  role: "user";
  content: string | PiContentBlock[];
  timestamp: number;
  source?: "voice" | "schedule";
} & Omit<PiVoiceMarks, "source">;
export type PiAssistantMessage = {
  role: "assistant";
  content: PiContentBlock[];
  provider?: string;
  model?: string;
  stopReason?: string;
  errorMessage?: string;
  rawStopReason?: string;
  timestamp: number;
  stella?: { hidden?: true; entry?: number };
} & PiVoiceMarks;
export type PiToolResultMessage = {
  role: "toolResult";
  toolCallId: string;
  toolName: string;
  content: PiContentBlock[];
  details?: unknown;
  isError: boolean;
  timestamp: number;
};
export type PiMessage = PiUserMessage | PiAssistantMessage | PiToolResultMessage | { role: "system"; content: unknown };

export type PiEntry = {
  id: number;
  conversationId: number;
  kind: string;
  model?: PiMessage[];
  data?: unknown;
  head?: number;
};

export type PiToolSlot = {
  callId: string;
  name: string;
  status: "pending" | "running" | "sleeping" | "waiting" | "done";
  output?: string;
  entry?: number;
};

export type PiMessageChange =
  | { type: "text_start" | "thinking_start" | "toolcall_start"; contentIndex: number; block: PiContentBlock }
  | { type: "text_delta" | "thinking_delta"; contentIndex: number; delta: string }
  | { type: "toolcall_delta"; contentIndex: number; path: (string | number)[]; delta: string }
  | { type: "block"; contentIndex: number; block: PiContentBlock }
  | { type: "message"; message: PiAssistantMessage };

export type PiSubmission = {
  id: number;
  type: "input" | "write";
  requestId?: string;
  status: "queued" | "placed" | "done" | "unanswered";
  entry?: number;
  answer?: number;
  reason?: string;
};

export type PiSendResult =
  | { status: "answered"; answeredBy?: AnswerEngine }
  | { status: "cancelled" }
  | { status: "no_reply"; reason?: "hidden" | "empty" }
  | { status: "unanswered"; reason: string; detail?: string };

export type PiChatEvent =
  | { type: "send_settled"; requestId: string; result: PiSendResult }
  | {
      type: "snapshot";
      entries: PiEntry[];
      run?: { inputs: number[]; first?: number };
      generation?: { attempt: number; message?: PiAssistantMessage; retry?: { at: number; error: string } };
      tools: PiToolSlot[];
      inbox: { id: number; mode: string }[];
    }
  | {
      type: "journal";
      records?: import("./conversation-protocol.js").JournalRecord[];
      frame?: Extract<import("./conversation-protocol.js").ServerFrame, { type: "tool" | "agents" | "hold" }>;
    }
  | { type: "run_start"; inputs: number[]; first?: number }
  | { type: "run_end"; inputs: number[] }
  | { type: "turn_start" }
  | { type: "turn_end" }
  | { type: "message_start"; message: PiMessage }
  | { type: "message_update"; changes: PiMessageChange[] }
  | { type: "message_end"; entry: PiEntry }
  | { type: "entry_appended"; entry: PiEntry }
  | { type: "tool_execution_start"; toolCallId: string; toolName: string; args: Record<string, unknown> }
  | {
      type: "tool_execution_update";
      toolCallId: string;
      toolName: string;
      output?: { trimStart?: number; append?: string } | { set: string };
    }
  | { type: "tool_execution_end"; toolCallId: string; toolName: string; entry?: PiEntry }
  | { type: "submission"; record: PiSubmission }
  | { type: "auto_retry_start"; attempt: number; at: number; errorMessage: string }
  | { type: "auto_retry_end"; attempt: number }
  | { type: "task_failed"; taskId: number; kind: string; message: string }
  | { type: "compaction_start"; reason: string; blocking: boolean }
  | { type: "compaction_end"; reason: string }
  | { type: "engine_status"; state: "running" | "compacting" | "model-fallback"; text: string }
  | {
      type: "engine_status";
      state: "usage-limit";
      text: string;
      until?: number;
      paused?: import("./claude-usage-limit.js").UsageLimitSummary;
      here?: true;
    }
  | { type: "engine_status"; state: "usage-limit-end"; text: string; resumed: boolean }
  | { type: "engine_status"; state: "login-required"; text: string; email?: string; cause?: "keychain" }
  | { type: "engine_status"; state: "login-required-end"; text: string; resumed: boolean }
  | { type: "safeguard"; notice: SafeguardNotice | null }
  | { type: "remote_turns"; turns: PiRemoteTurn[] }
  | { type: "brain"; brain: PiChatBrainResult }
  | { type: "send_failed"; requestId: string; message: string }
  | { type: "send_moved"; requestId: string; userMessageId: string }
  | { type: "model_picked"; pick: string }
  | { type: "agents_changed" };

export type PiRemoteTurn = {
  turnId: string;
  clientMsgId?: string;
};

export type ChatSendContext = Omit<ChatContext, "regionScreenshots" | "files">;

export const chatSendContext = ({
  regionScreenshots: _regionScreenshots,
  files: _files,
  ...context
}: ChatContext): ChatSendContext => context;

export type PiChatSend = {
  selectedText?: string | null;
  chatContext?: ChatSendContext | null;
  attachments?: unknown[];
  deviceId?: string;
  platform?: string;
  timezone?: string;
  locale?: string;
  mode?: string;
  messageMetadata?: Record<string, unknown>;
  agentType?: string;
  storageMode?: "cloud" | "local";
  followSender?: boolean;
  failover?: boolean;
};

export type PiChatPlacedResult = {
  placed: {
    runId: string;
    userMessageId: string;
  };
};

export type PiChatRequest =
  | { op: "submit"; conversationId: string; requestId: string; text: string; send?: PiChatSend }
  | { op: "abort"; conversationId: string; dispatchIds?: string[]; localTurnId?: string }
  | { op: "watch"; conversationId: string }
  | { op: "unwatch"; conversationId: string }
  | { op: "older"; conversationId: string; beforeEntryId: number }
  | { op: "agents"; conversationId: string }
  | { op: "follow"; conversationId: string }
  | { op: "sendFailed"; conversationId: string; requestId: string; message: string }
  | { op: "sendMoved"; conversationId: string; requestId: string; userMessageId: string }
  | { op: "journaled"; conversationId: string; requestId: string }
  | { op: "sendResult"; conversationId: string; requestId: string }
  | { op: "sendStatus"; conversationId: string; requestId: string; dispatchId?: string; wake?: boolean }
  | { op: "sendFence"; conversationId: string; requestId: string; dispatchId?: string }
  | { op: "files"; conversationId: string }
  | { op: "journal"; conversationId: string }
  | { op: "safeguard"; conversationId: string; action: SafeguardAction }
  /** The window saw a task of `account` start or end, for the phone. */
  | {
      op: "activity";
      conversationId: string;
      account: string;
      kind: import("./backend/devices.js").ActivityNotificationKind;
      taskId: string;
      startedAt: number;
      title?: string;
    }
  | { op: "resumeUsageLimit"; conversationId: string; choice?: import("./claude-usage-limit.js").UsageLimitChoice }
  | {
      op: "brain";
      conversationId: string;
      fresh?: boolean;
    }
  | { op: "move"; conversationId: string; target: PiChatMoveTarget }
  | { op: "importLocal"; conversationId: string; fromConversationId: string }
  | { op: "welcome"; conversationId: string; guide?: InstallGuide };

/** Asked by the runtime itself: which of these local chats went to the signed-in account completely, and to which chat of it. */
export type PiCopiedChatsRequest = { op: "copiedChats"; conversationIds: string[] };

export type PiJournalRequest =
  | { op: "journal.head"; conversationId: string }
  | { op: "journal.range"; conversationId: string; fromSeq: number; toSeq: number; limit: number }
  | { op: "journal.cancel"; conversationId: string; turnId: string }
  | { op: "journal.withdraw"; conversationId: string; clientMsgId: string }
  | { op: "journal.watch"; conversationId: string; watcher: string; on: boolean }
  | {
      op: "journal.turn";
      conversationId: string;
      clientMsgId: string;
      prompt: string;
      attachments?: import("./protocol/index.js").RuntimeAttachmentRef[];
      context?: import("./turn-plane/turn-start.js").CloudTurnContext;
      locale?: string;
      timezone?: string;
    };

export const PI_CHAT_UNCONFIRMED_SEND = "Stella couldn't confirm this message was delivered.";

export type PiChatSendStatus =
  | { status: "pending" | "journaled" }
  | { status: "unknown"; settled?: boolean }
  | { status: "unplaced"; message: string }
  | { status: "gone" };

export type PiChatWelcomeResult = { seeded: boolean };

/** `kept`: it was written on another server, so it stays on this computer. */
export type PiChatImportLocalResult = { imported: number; answering: boolean; kept?: true };

export type PiChatMoveTarget = { mode: "automatic" } | { mode: "cloud" } | { mode: "device"; deviceId: string };

export type PiChatBrainAway = { deviceId: string; label?: string };

export type PiChatBrainResult =
  | { here: true; away?: PiChatBrainAway }
  | { here: false; target: { mode: "cloud" } | { mode: "device"; deviceId: string }; label?: string; away?: PiChatBrainAway };

export type PiChatUsageRequest = {
  op: "usage";
  fromMs?: number;
  toMs?: number;
  conversationId?: string;
  threadId?: string;
  limit?: number;
};

export type PiChatWatchResult = {
  snapshot: Extract<PiChatEvent, { type: "snapshot" }>;
  hasOlder: boolean;
  remote?: PiRemoteTurn[];
};

export type PiChatOlderResult = { entries: PiEntry[]; hasOlder: boolean };

export type PiChatAgent = {
  threadId: string;
  description: string;
  status: "running" | "waiting" | "completed" | "error";
  startedAt: number;
  updatedAt: number;
  assistantMessages: string[];
  error?: string;
  agentStatus?: AgentStatus;
  waitingFor?: string;
  wakers?: string[];
  /** It has ended its own turn and this helper is doing the work. */
  helperAtWork?: { threadId: string; description: string };
  paused?: LocalAgentPause;
  longCall?: CurrentToolCall;
};

export type PiChatAgentsResult = { agents: PiChatAgent[] };

export type PiChatEventsPayload = { conversationId: string; events: PiChatEvent[] };

export type PiChatState = {
  entries: PiEntry[];
  hasOlder: boolean;
  running: boolean;
  runFirst?: number;
  streaming?: PiAssistantMessage;
  tools: Record<string, { name: string; status: PiToolSlot["status"]; output?: string; activity?: string }>;
  requestIds: Record<number, string>;
  queued: string[];
  retry?: { at: number; error: string };
  failure?: string;
  compacting: boolean;
  engineStatus?: string;
  safeguard?: SafeguardNotice;
  remote: PiRemoteTurn[];
};

export const emptyPiChat = (): PiChatState => ({
  entries: [],
  hasOlder: false,
  running: false,
  tools: {},
  requestIds: {},
  queued: [],
  compacting: false,
  remote: [],
});

export const mergePiEntries = (entries: readonly PiEntry[], more: readonly PiEntry[]): PiEntry[] => {
  if (more.length === 0) return entries as PiEntry[];
  const byId = new Map<number, PiEntry>();
  for (const entry of entries) byId.set(entry.id, entry);
  for (const entry of more) byId.set(entry.id, entry);
  return [...byId.values()].sort((a, b) => a.id - b.id);
};

const appendEntry = (entries: PiEntry[], entry: PiEntry): PiEntry[] => {
  const last = entries[entries.length - 1];
  if (!last || last.id < entry.id) return [...entries, entry];
  return mergePiEntries(entries, [entry]);
};

const applyChange = (message: PiAssistantMessage, change: PiMessageChange): PiAssistantMessage => {
  if (change.type === "message") return change.message;
  const content = [...message.content];
  const at = change.contentIndex;
  switch (change.type) {
    case "text_start":
    case "thinking_start":
    case "toolcall_start":
    case "block":
      content[at] = change.block;
      break;
    case "text_delta": {
      const block = content[at];
      content[at] = { type: "text", text: (block?.type === "text" ? block.text : "") + change.delta };
      break;
    }
    case "thinking_delta": {
      const block = content[at];
      content[at] = { type: "thinking", thinking: (block?.type === "thinking" ? block.thinking : "") + change.delta };
      break;
    }
    case "toolcall_delta":
      return message;
  }
  return { ...message, content };
};

const toolOutput = (
  previous: string | undefined,
  output: Extract<PiChatEvent, { type: "tool_execution_update" }>["output"],
): string | undefined => {
  if (!output) return previous;
  if ("set" in output) return output.set;
  const kept = (previous ?? "").slice(output.trimStart ?? 0);
  return kept + (output.append ?? "");
};

/** What a call that was already running when this window joined is doing, from its call in the entries. */
const slotActivity = (entries: PiChatState["entries"], callId: string, name: string): string | undefined => {
  for (let index = entries.length - 1; index >= 0 && index >= entries.length - 40; index -= 1) {
    const message = entries[index]!.model?.[0];
    if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block.type !== "toolCall" || block.id !== callId) continue;
      const activity = workingToolName(name, block.arguments);
      return activity !== name ? activity : undefined;
    }
  }
  return undefined;
};

const reduceOne = (state: PiChatState, event: PiChatEvent): PiChatState => {
  switch (event.type) {
    case "snapshot": {
      const tools: PiChatState["tools"] = {};
      const entries = mergePiEntries(state.entries, event.entries);
      for (const slot of event.tools) {
        const activity = state.tools[slot.callId]?.activity ?? slotActivity(entries, slot.callId, slot.name);
        tools[slot.callId] = {
          name: slot.name,
          status: slot.status,
          ...(slot.output ? { output: slot.output } : {}),
          ...(activity ? { activity } : {}),
        };
      }
      const idle = event.run === undefined;
      return {
        ...state,
        entries,
        running: !idle,
        runFirst: event.run?.first,
        ...(idle && event.inbox.length === 0 ? { queued: [] } : {}),
        ...(idle ? { compacting: false, engineStatus: undefined } : {}),
        ...(event.generation?.message ? { streaming: event.generation.message } : { streaming: undefined }),
        ...(event.generation?.retry ? { retry: event.generation.retry } : { retry: undefined }),
        tools,
      };
    }
    case "run_start":
      return { ...state, running: true, runFirst: event.first, failure: undefined, tools: {} };
    case "run_end":
      return { ...state, running: false, runFirst: undefined, streaming: undefined, retry: undefined, compacting: false, engineStatus: undefined };
    case "message_start":
      return event.message.role === "assistant" ? { ...state, streaming: event.message } : state;
    case "message_update": {
      if (!state.streaming) return state;
      let streaming = state.streaming;
      for (const change of event.changes) streaming = applyChange(streaming, change);
      return { ...state, streaming };
    }
    case "message_end":
      return {
        ...state,
        entries: appendEntry(state.entries, event.entry),
        ...(event.entry.kind === "pi.assistant" ? { streaming: undefined, retry: undefined } : {}),
      };
    case "entry_appended":
      return { ...state, entries: appendEntry(state.entries, event.entry) };
    case "tool_execution_start": {
      const activity = workingToolName(event.toolName, event.args);
      return {
        ...state,
        tools: {
          ...state.tools,
          [event.toolCallId]: {
            name: event.toolName,
            status: "running",
            ...(activity !== event.toolName ? { activity } : {}),
          },
        },
      };
    }
    case "tool_execution_update": {
      const slot = state.tools[event.toolCallId];
      const output = toolOutput(slot?.output, event.output);
      return {
        ...state,
        tools: {
          ...state.tools,
          [event.toolCallId]: {
            name: event.toolName,
            status: slot?.status ?? "running",
            ...(slot?.activity ? { activity: slot.activity } : {}),
            ...(output ? { output } : {}),
          },
        },
      };
    }
    case "tool_execution_end":
      return {
        ...state,
        entries: event.entry ? appendEntry(state.entries, event.entry) : state.entries,
        tools: {
          ...state.tools,
          [event.toolCallId]: {
            name: event.toolName,
            status: "done",
            ...(state.tools[event.toolCallId]?.activity ? { activity: state.tools[event.toolCallId]!.activity } : {}),
          },
        },
      };
    case "submission": {
      const { record } = event;
      if (record.type !== "input" || !record.requestId) return state;
      const requestId = record.requestId;
      const queued = record.status === "queued"
        ? state.queued.includes(requestId) ? state.queued : [...state.queued, requestId]
        : state.queued.filter((id) => id !== requestId);
      const requestIds = record.entry !== undefined && state.requestIds[record.entry] !== requestId
        ? { ...state.requestIds, [record.entry]: requestId }
        : state.requestIds;
      return { ...state, queued, requestIds };
    }
    case "remote_turns":
      return { ...state, remote: event.turns };
    case "safeguard":
      return { ...state, safeguard: event.notice ?? undefined };
    case "auto_retry_start":
      return { ...state, retry: { at: event.at, error: event.errorMessage } };
    case "auto_retry_end":
      return { ...state, retry: undefined };
    case "task_failed":
    case "send_failed":
      return { ...state, failure: event.message };
    case "compaction_start":
      return event.blocking ? { ...state, compacting: true } : state;
    case "compaction_end":
      return { ...state, compacting: false };
    case "engine_status":
      if (event.state === "compacting") return { ...state, compacting: true, engineStatus: event.text };
      if (event.state === "running") {
        return { ...state, compacting: false, engineStatus: event.text === ENGINE_WORKING_TEXT ? undefined : event.text };
      }
      if (event.state === "login-required") return { ...state, compacting: false, engineStatus: event.text };
      if (event.state === "login-required-end") return { ...state, engineStatus: undefined };
      return state;
    default:
      return state;
  }
};

export const reducePiChat = (state: PiChatState, events: readonly PiChatEvent[]): PiChatState => {
  let next = state;
  for (const event of events) next = reduceOne(next, event);
  return next;
};

export const piMessageText = (message: PiMessage | undefined): string => {
  if (!message || message.role === "system") return "";
  if (typeof message.content === "string") return message.content;
  return message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
};

export const OUTPUT_LIMIT_NOTICE = "Stella's answer was cut off at the model's output limit.";

export const piTerminalNotice = (message: {
  stopReason?: string;
  errorMessage?: string;
  rawStopReason?: string;
}): { phase: "completed" | "failed" | "canceled"; notice: string } | undefined =>
  message.stopReason === "length"
    ? { phase: "completed", notice: OUTPUT_LIMIT_NOTICE }
    : message.stopReason === "error"
      ? {
          phase: "failed",
          notice:
            (isSafeguardBlock(message) ? SAFEGUARD_TERMINAL_NOTICE : null) ??
            (message.errorMessage?.trimStart().startsWith("[antigravity/usage-limit]")
              ? `Stella couldn't answer: your Google account reached its Gemini usage limit (${message.errorMessage.replace(ENGINE_ERROR_MARK, "").trim().replace(/\.$/, "")}).`
              : null) ??
            stellaUsageLimitText(message.errorMessage) ??
            sessionUnavailableNotice(message.errorMessage) ??
            modelUnavailableNotice(message.errorMessage) ??
            executionMismatchText(message.errorMessage) ??
            (message.errorMessage?.trimStart().startsWith("[claude-code/not-installed]")
              ? "Stella couldn't answer: Claude Code isn't installed on this computer."
              : null) ??
            (/^\s*\[(?:claude-code\/(?:login-required|keychain-unreachable)|antigravity\/login-required|local-model\/(?:unreachable|missing))\]/.test(message.errorMessage ?? "")
              ? (message.errorMessage ?? "").replace(ENGINE_ERROR_MARK, "").trim()
              : null) ??
            `Stella couldn't answer: ${message.errorMessage?.replace(ENGINE_ERROR_MARK, "").replace(TRAILING_ENGINE_ERROR_MARK, "").trim() || "the model request failed."}`,
        }
      : message.stopReason === "aborted"
        ? { phase: "canceled", notice: "Stopped." }
        : undefined;

const ENGINE_ERROR_MARK = /^\s*\[[a-z-]+\/[a-z-]+\]\s*/;
const TRAILING_ENGINE_ERROR_MARK = /\s*\[[a-z-]+\/[a-z-]+\]\s*$/;
const ENGINE_WORKING_TEXT = "Working";

export const PI_REPORT_RE = /^\[(Agent completed|Task failed|Task canceled|Subagent paused)\]/;
const LEADING_SYSTEM_REMINDER_RE = /^<system-reminder>[\s\S]*?<\/system-reminder>\s*/;

const AGENT_NOTE_RE = /^<agent-message from="[^"\n]*" thread_id="[^"\n]*"(?: relation="[^"\n]*")?>\n[\s\S]*\n<\/agent-message>$/;

export const PI_LATE_ANSWER_PREFIX = "[Late answer]";

export const isPiAgentText = (text: string): boolean => {
  const body = text.trimStart().replace(LEADING_SYSTEM_REMINDER_RE, "");
  return (
    PI_REPORT_RE.test(body) ||
    body.startsWith(PI_LATE_ANSWER_PREFIX) ||
    AGENT_NOTE_RE.test(text.trim())
  );
};

export const PI_ASK_FIRST_PREFIX = "Before asking the user, I'm checking with you.";

const ASK_FIRST_NOTE_RE = /^<agent-message from="[^"\n]*" thread_id="[^"\n]*"(?: relation="[^"\n]*")?>\n([\s\S]*)\n<\/agent-message>$/;

export const isPiAskFirstText = (text: string): boolean =>
  ASK_FIRST_NOTE_RE.exec(text.trim())?.[1]?.startsWith(PI_ASK_FIRST_PREFIX) === true;

export const isPiAskFirstInput = (message: PiUserMessage): boolean =>
  typeof message.content === "string"
    ? isPiAskFirstText(message.content)
    : message.content.some((part) => part.type === "text" && isPiAskFirstText(part.text));

export const isPiAgentInput = (message: PiUserMessage): boolean =>
  typeof message.content === "string"
    ? isPiAgentText(message.content)
    : message.content.some((part) => part.type === "text" && isPiAgentText(part.text));

export const isPiScheduledInput = (message: PiUserMessage): boolean =>
  message.source === "schedule" ||
  (typeof message.content !== "string" &&
    message.content.some((part) => (part.type === "text" || part.type === "image") && part.stella?.source === "schedule"));

export const piUserHidden = (message: PiUserMessage): boolean => {
  const { text, display } = piUserView(message);
  return (
    isPiScheduledInput(message) ||
    isPiAgentText(piMessageText(message)) ||
    isPiAgentText(text) ||
    (!text.trim() && !display)
  );
};

export const piAgentReport = (message: PiUserMessage): AgentReportEnvelope | null => {
  if (typeof message.content === "string") return null;
  for (const part of message.content) {
    if (part.type !== "text") continue;
    const envelope = parseAgentReportEnvelope(part.stella?.agentReport);
    if (envelope) return envelope;
  }
  return null;
};

export const piJournalUserMessage = (
  message: PiUserMessage,
): { message: Record<string, unknown>; hidden: boolean; clientMsgId?: string } => {
  const { text, display } = piUserView(message);
  const clientMsgId =
    typeof message.content === "string"
      ? undefined
      : message.content.flatMap((part) =>
          (part.type === "text" || part.type === "image") && part.stella?.clientMsgId ? [part.stella.clientMsgId] : [],
        )[0];
  const hidden = piUserHidden(message);
  const agentReport = hidden ? piAgentReport(message) : null;
  const sentAfterEntry = hidden ? undefined : piSentAfterEntry(message);
  const images: PiContentBlock[] = [];
  const files: Array<Record<string, unknown>> = [];
  const drivePaths: string[] = [];
  for (const attachment of display?.attachments ?? []) {
    const drivePath = attachment.drivePath ?? drivePathFromSignedDriveUrl(attachment.url);
    if (drivePath) {
      if (!drivePaths.includes(drivePath)) drivePaths.push(drivePath);
      continue;
    }
    const match = attachment.kind === "image" ? /^data:([^;,]+);base64,(.+)$/s.exec(attachment.url ?? "") : null;
    if (match) images.push({ type: "image", mimeType: match[1]!, data: match[2]! });
    else if (attachment.kind === "file") files.push({ ...attachment, kind: "file" });
  }
  const providerAttachments = [
    ...new Set([...piProviderAttachmentPaths(message), ...drivePaths]),
  ];
  const pastedTexts =
    hidden || typeof message.content === "string"
      ? []
      : message.content.flatMap((part) =>
          part.type === "text" && part.stella?.hidden ? pastedTextsInContext(part.text) : [],
        );
  const metadata = {
    ...(display?.context ? { context: display.context } : {}),
    ...(pastedTexts.length > 0 ? { pastedTexts } : {}),
  };
  return {
    hidden,
    ...(clientMsgId ? { clientMsgId } : {}),
    message: {
      role: "user",
      content: [{ type: "text", text: hidden ? piMessageText(message) : text }, ...images],
      timestamp: message.timestamp,
      ...(message.source
        ? { source: message.source }
        : isPiScheduledInput(message)
          ? { source: "schedule" }
          : {}),
      ...(message.voiceSession ? { voiceSession: message.voiceSession } : {}),
      ...(files.length > 0 ? { attachments: files } : {}),
      ...(providerAttachments.length > 0 ? { providerContext: { attachments: providerAttachments } } : {}),
      ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
      ...(agentReport ? { agentReport } : {}),
      ...(sentAfterEntry !== undefined ? { sentAfterEntry } : {}),
    },
  };
};

export const withSentAfterEntry = (content: string | PiUserPart[], entryId: number): PiUserPart[] => {
  const parts: PiUserPart[] = typeof content === "string" ? [{ type: "text", text: content }] : [...content];
  const at = parts.findIndex((part) => !part.stella?.hidden);
  if (at < 0) return parts;
  const part = parts[at]!;
  parts[at] = { ...part, stella: { ...part.stella, sentAfterEntry: entryId } };
  return parts;
};

export const piSentAfterEntry = (message: PiUserMessage): number | undefined => {
  if (typeof message.content === "string") return undefined;
  for (const part of message.content) {
    if ((part.type === "text" || part.type === "image") && typeof part.stella?.sentAfterEntry === "number") {
      return part.stella.sentAfterEntry;
    }
  }
  return undefined;
};

export const withPiEntry = <T extends object>(message: T, entryId: number): T => {
  const stella = (message as { stella?: Record<string, unknown> }).stella;
  return { ...message, stella: { ...stella, entry: entryId } };
};

export const piEntryOf = (payload: unknown): number | undefined => {
  const entry = (payload as { stella?: { entry?: unknown } } | null | undefined)?.stella?.entry;
  return typeof entry === "number" && Number.isSafeInteger(entry) ? entry : undefined;
};

export const piProviderAttachmentPaths = (message: PiUserMessage): string[] => {
  const raw = (message as { providerContext?: { attachments?: unknown } }).providerContext?.attachments;
  return Array.isArray(raw)
    ? raw.filter((path): path is string => typeof path === "string" && path.length > 0 && path.length <= 400)
    : [];
};

export const piUserView = (message: PiUserMessage): { text: string; display?: PiUserDisplay } => {
  if (typeof message.content === "string") return { text: message.content };
  let display: PiUserDisplay | undefined;
  const text: string[] = [];
  for (const part of message.content) {
    if ((part.type === "text" || part.type === "image") && part.stella?.display) display ??= part.stella.display;
    if (part.type === "text" && !part.stella?.hidden) text.push(part.text);
  }
  return { text: text.join("\n"), ...(display ? { display } : {}) };
};

const isHostOnly = (entry: PiEntry | undefined): boolean => entry?.kind === "pi.system";

const unsigned = <T>(value: T): T =>
  JSON.parse(JSON.stringify(value, (key, field) => (key === "thinkingSignature" || key === "textSignature" ? undefined : field))) as T;

export const piEventsForClients = (events: readonly PiChatEvent[]): PiChatEvent[] => {
  const out: PiChatEvent[] = [];
  for (const event of events) {
    switch (event.type) {
      case "snapshot":
        out.push(unsigned({ ...event, entries: event.entries.filter((entry) => !isHostOnly(entry)) }));
        break;
      case "message_end":
      case "entry_appended":
        if (!isHostOnly(event.entry)) out.push(unsigned(event));
        break;
      case "message_start":
      case "message_update":
      case "tool_execution_end":
        out.push(unsigned(event));
        break;
      default:
        out.push(event);
    }
  }
  return out;
};

export const piEntriesForClients = (
  entries: readonly PiEntry[],
  maxBytes: number,
): { entries: PiEntry[]; trimmed: boolean } => {
  const kept: PiEntry[] = [];
  let bytes = 0;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (isHostOnly(entry)) continue;
    const clean = unsigned(entry);
    bytes += JSON.stringify(clean).length;
    if (bytes > maxBytes && kept.length > 0) return { entries: kept.reverse(), trimmed: true };
    kept.push(clean);
  }
  return { entries: kept.reverse(), trimmed: false };
};
