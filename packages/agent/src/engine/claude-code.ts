import type { Context } from "@earendil-works/chord/context";
import { engineFailureMarkOf } from "@stella/contracts/engine-failure-marks";
import {
  createAssistantMessageEventStream,
  getCurrentSystemPrompt,
  getCurrentTools,
  parseStreamingJson,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type ImageContent,
  type Message,
  type Model,
  type ModelThinkingLevel,
  type SimpleStreamOptions,
  type StreamOptions,
  type TextContent,
  type ThinkingContent,
  type ToolCall,
  type TranscriptContext,
  type Usage,
} from "@earendil-works/pi-ai";
import { obj } from "@earendil-works/pi-schema";
import { createProvider, type Provider } from "@earendil-works/pi-ai/models";
import {
  AgentDoc,
  CompactionTask,
  defineExtension,
  defineTool,
  GenerationTask,
  hook,
  ProviderDoc,
  ToolTask,
  wrapTool,
  type ConversationId,
  type Extension,
  type HookApi,
  type ModelRef,
  type ToolExecutionApi,
  type ToolExecutionResult,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { splitFastMode } from "@stella/contracts/agent-engine";
import { ANTIGRAVITY_MODEL_IDS } from "@stella/contracts/engine-model-catalog";
import { isPiAgentInput, type PiUserMessage } from "@stella/contracts/pi-chat";
import { isSafeguardBlockText, markSafeguardBlock } from "@stella/contracts/safeguard-block";
import type { PlanUsage } from "@stella/contracts/plan-usage";
import type { UsageLimitChoice, UsageLimitOffer } from "@stella/contracts/claude-usage-limit";
import {
  claudeCodeAutoCompactWindow,
  CONTEXT_SIZE_DIAGNOSTIC,
  isContextHandoffNotesRequest,
  isContextHandoffNudge,
  isContextHandoffText,
} from "@stella/contracts/context-handoff";
import { isSilentReplyText, SILENT_REPLY_MARKER } from "@stella/contracts/reply-refs";
import { stellaToolNameOf } from "@stella/contracts/claude-code-tool-names";
import { createHash } from "node:crypto";
import { ANTIGRAVITY_NATIVE_TOOLS, resolveAntigravityToolSet } from "@stella/runtime/kernel/integrations/antigravity-native-tools";
import { resolveClaudeCodeToolSet } from "@stella/runtime/kernel/integrations/claude-code-native-tools";
import type { ClaudeCodeCompaction } from "@stella/runtime/kernel/integrations/claude-code-compaction";
import { fitCodeDescriptionForClaudeCode } from "@stella/runtime/kernel/tools/code-catalog";
import { STEP_CUTS, type StepCutCause } from "@stella/contracts/step-cuts";
import { StellaAgentDoc, type StellaAgentRole } from "../stella/agent-doc.ts";
import { asksForSwitch } from "../stella/execution.ts";
import { residentContextAsOf, residentContextKind, withResidentContext } from "../stella/resident-context.ts";
import { claudeCodeTranscript, type ClaudeCodeTranscriptMeta } from "@stella/runtime/kernel/integrations/claude-code-transcript";
import { isImageRef } from "@stella/runtime/kernel/shared/image-ref";
import { isPiCompactionBoundary } from "../stella/handover.ts";
import { isSafeguardContextBoundary } from "../stella/safeguard.ts";
import { ANTIGRAVITY_CLI_ENGINE_EXTENSION, ANTIGRAVITY_CLI_PROVIDER_ID, CLAUDE_CODE_ENGINE_EXTENSION, CLAUDE_CODE_PROVIDER_ID } from "./selection.ts";
import { abandonToolCall } from "./abandoned-calls.ts";
import { noteNativeToolCall } from "./native-calls.ts";

export { CLAUDE_CODE_ENGINE_EXTENSION, CLAUDE_CODE_PROVIDER_ID, engineExtensionChange } from "./selection.ts";
export const CLAUDE_CODE_API = "claude-code-cli";
const CLOUD_CLAUDE_CODE_API = "claude-code";

export const CLAUDE_CODE_BUILTIN_TOOLS = [
  "Read",
  "Edit",
  "Write",
  "Bash",
  "TaskStop",
  "Monitor",
  "Grep",
  "Glob",
  "WebSearch",
  "WebFetch",
  "TaskCreate",
  "TaskUpdate",
  "TodoWrite",
] as const;
const CLI_WEB_TOOLS: readonly string[] = ["WebSearch", "WebFetch"];

const sameToolName = (name: string): string => name;
const ENGINE_ONLY_TOOLS = ["TaskStop", "Monitor", "Grep", "Glob", "WebSearch", "WebFetch", "TaskCreate", "TaskUpdate", "TodoWrite"] as const;
const WRAPPED_TOOLS = ["Read", "Edit", "Write", "Bash"] as const;

export const claudeCodeContextWindow = (model: string): number => (/\[1m\]/i.test(model) ? 1_000_000 : 200_000);

export const CLAUDE_CODE_MODEL_ALIASES = [
  "default",
  "best",
  "fable",
  "opus",
  "sonnet",
  "haiku",
  "opusplan",
  "sonnet[1m]",
  "opus[1m]",
] as const;

export type CliEngineFlavor = {
  providerId: string;
  extensionName: string;
  api: string;
  label: string;
  modelAliases: readonly string[];
  engineOnlyTools: readonly string[];
  wrappedTools: readonly (typeof WRAPPED_TOOLS)[number][];
  builtinTools: readonly string[];
  webTools: readonly string[];
  contextWindow(model: string): number;
  toolSet(args: { role: ClaudeCodeRole; catalog: ClaudeCodeToolSpec[]; builtinsOff: boolean }): {
    tools: ClaudeCodeToolSpec[];
    nativeTools: readonly string[];
  };
};

export const CLAUDE_CODE_FLAVOR: CliEngineFlavor = {
  providerId: CLAUDE_CODE_PROVIDER_ID,
  extensionName: CLAUDE_CODE_ENGINE_EXTENSION,
  api: CLAUDE_CODE_API,
  label: "Claude Code",
  modelAliases: CLAUDE_CODE_MODEL_ALIASES,
  engineOnlyTools: ENGINE_ONLY_TOOLS,
  wrappedTools: WRAPPED_TOOLS,
  builtinTools: CLAUDE_CODE_BUILTIN_TOOLS,
  webTools: CLI_WEB_TOOLS,
  contextWindow: claudeCodeContextWindow,
  toolSet: ({ role, catalog, builtinsOff }) => resolveClaudeCodeToolSet({ role, catalog, builtinsOff }),
};

export const ANTIGRAVITY_CLI_API = "antigravity-cli-acp";
export const ANTIGRAVITY_NATIVE_PREFIX = "agy_";
export const ANTIGRAVITY_OTHER_TOOL = `${ANTIGRAVITY_NATIVE_PREFIX}tool`;
export const ANTIGRAVITY_CLI_FLAVOR: CliEngineFlavor = {
  providerId: ANTIGRAVITY_CLI_PROVIDER_ID,
  extensionName: ANTIGRAVITY_CLI_ENGINE_EXTENSION,
  api: ANTIGRAVITY_CLI_API,
  label: "Gemini",
  modelAliases: ANTIGRAVITY_MODEL_IDS,
  engineOnlyTools: [...ANTIGRAVITY_NATIVE_TOOLS.map((name) => `${ANTIGRAVITY_NATIVE_PREFIX}${name}`), ANTIGRAVITY_OTHER_TOOL],
  wrappedTools: [],
  builtinTools: [...ANTIGRAVITY_NATIVE_TOOLS.map((name) => `${ANTIGRAVITY_NATIVE_PREFIX}${name}`), ANTIGRAVITY_OTHER_TOOL],
  webTools: [],
  contextWindow: () => 1_048_576,
  toolSet: resolveAntigravityToolSet,
};

const CLAUDE_CODE_CONTEXT_WINDOW = 100_000_000;
const CLAUDE_CODE_MAX_TOKENS = 128_000;
const SEEN_LIMIT = 400;
const REBUILD_MAX_CHARS = 48_000;
const REBUILD_HANDOFF_MAX_CHARS = 1_600_000;
const UPDATE_MAX_MESSAGE_CHARS = 12_000;
const SUPERSEDED_SETTLE_MS = 10_000;

export type ClaudeCodeRole = "orchestrator" | "worker";
export type { ClaudeCodeCompaction };

export type ClaudeCodeSessionRef = {
  conversationId: string;
  threadId?: string;
  role: ClaudeCodeRole;
  sessionKey: string;
  cwd?: string;
  ephemeral?: true;
};

export type ClaudeCodeToolSpec = { name: string; description: string; parameters: Record<string, unknown> };
export type ClaudeCodeToolOutcome = { content: (TextContent | ImageContent)[]; isError?: boolean };
export type ClaudeCodeStatus =
  | { state: "running" | "compacting" | "model-fallback"; text: string }
  | { state: "usage-limit"; text: string; until?: number; monthly?: true; offer?: UsageLimitOffer }
  | { state: "usage-limit-end"; text: string; resumed: boolean }
  | { state: "login-required"; text: string; email?: string; cause?: "keychain" }
  | { state: "login-required-end"; text: string; resumed: boolean };

export type ClaudeCodeBackgroundWake = {
  id: string;
  tasks: { summary: string; status?: string; outputFile?: string }[];
};

export type ClaudeCodeRuns = { model: string; fastMode: boolean; thinkingLevel: ModelThinkingLevel };

export type ClaudeCodeTurnSpec = {
  session: ClaudeCodeSessionRef;
  resumeSessionId?: string;
  model: string;
  fastMode?: boolean;
  thinkingLevel: ModelThinkingLevel;
  systemPrompt: string;
  prompt: string;
  images: ImageContent[];
  resumeFallbackPrompt: string;
  resumeFallbackImages?: ImageContent[];
  reseed?(): Promise<{ sessionId: string; prompt: string } | undefined>;
  tools: ClaudeCodeToolSpec[];
  nativeTools: readonly string[];
  signal: AbortSignal;
  executeTool(toolUseId: string, name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<ClaudeCodeToolOutcome>;
  onEvent(event: Record<string, unknown>): void;
  onNativeToolEnd(end: { toolUseId: string; result: string; isError: boolean }): void;
  onStatus(status: ClaudeCodeStatus): void;
  onSessionId(sessionId: string): void;
  onPromptAccepted?(): void;
  onCompaction(compaction: ClaudeCodeCompaction): void;
  control(turn: {
    inject(input: { text: string; images: ImageContent[]; onConsumed?: () => void; onDropped?: () => void }): boolean;
    endStep(): boolean;
  }): void;
  toolSetAfterStep(): { tools: ClaudeCodeToolSpec[]; nativeTools: readonly string[]; prompt: string; runs: ClaudeCodeRuns } | undefined;
  /** Why the session's last step was cut off; undefined when nothing cut it. */
  cut?: StepCutCause;
  onBackgroundWake(wake: ClaudeCodeBackgroundWake): void;
  onBackgroundTasks?(tasks: readonly { id: string; description: string }[]): void;
  backgroundWake: boolean;
  quiet: boolean;
  compact?: true;
  fork?: true;
  textOnly?: true;
};

export type ClaudeCodeTransport = {
  runTurn(spec: ClaudeCodeTurnSpec): Promise<{ text: string; sessionId: string }>;
  forks?: boolean;
  /** `toolSetAfterStep` can also change what the turn runs on. */
  runsAfterStep?: boolean;
  prepareFork?(session: ClaudeCodeSessionRef, sessionId: string): Promise<boolean>;
  preflight?(session: ClaudeCodeSessionRef): Promise<void>;
  resume?(session: ClaudeCodeSessionRef, args: { held?: string; lastReply?: string }): Promise<{ sessionId?: string; restored?: boolean }>;
  hydrate?(session: ClaudeCodeSessionRef, transcript: (meta: ClaudeCodeTranscriptMeta) => string): Promise<string>;
  inlineImages?<T extends { type: string }>(content: readonly T[]): Promise<readonly T[]>;
  close?(session: ClaudeCodeSessionRef): void;
  release?(session: ClaudeCodeSessionRef): void;
  wakeUsageLimitHolds?(sessionKeys: ReadonlySet<string>, choice?: UsageLimitChoice): number;
};

export type ClaudeCodeSessionRecord = {
  cliSessionId?: string;
  open?: true;
  /** When the newest turn began: a cut noted since is that turn's. */
  openedAt?: number;
  /** The newest turn was cut off before it ended, and no turn has said so yet. */
  cut?: { cause?: StepCutCause };
  seen: string[];
  undelivered?: string[];
  context?: string;
  boundary?: string;
};
export type ClaudeCodeSessionStore = {
  read(piSessionId: string): Promise<ClaudeCodeSessionRecord | undefined>;
  write(piSessionId: string, record: ClaudeCodeSessionRecord): Promise<void>;
};

type Binding = {
  session: ClaudeCodeSessionRef;
  builtinsOff: boolean;
  piConversationId: ConversationId;
  cut?: StellaAgentRole["cut"];
};

type QueueItem = { kind: "event"; event: Record<string, any> } | { kind: "end" };

type CallRecord = {
  turn: Turn;
  name: string;
  native: boolean;
  truncated?: string;
  settled?: true;
};

const startsTool = (event: Record<string, any>): boolean => {
  if (event.type === "stream_event") {
    const source = event.event;
    return source?.type === "content_block_start" && source.content_block?.type === "tool_use";
  }
  if (event.type === "assistant") {
    const content = event.message?.content;
    return Array.isArray(content) && content.some((block: any) => block?.type === "tool_use");
  }
  return false;
};

type NativeResult = { text: string; isError: boolean };

type Turn = {
  id: string;
  session: Session;
  abort: AbortController;
  done: boolean;
  settled: Promise<void>;
  settle: () => void;
  outcome?: { ok: true; text: string } | { ok: false; error: unknown };
  queue: QueueItem[];
  wake?: () => void;
  callIds: Set<string>;
  prompted?: Message[];
  context?: string;
  unsent: Message[];
  waiting: Map<string, (outcome: ClaudeCodeToolOutcome) => void>;
  early: Map<string, ClaudeCodeToolOutcome>;
  claimed: Set<string>;
  refused: Map<string, string>;
  gates: Set<() => boolean>;
  inject?: (input: { text: string; images: ImageContent[]; onConsumed?: () => void; onDropped?: () => void }) => boolean;
  endStep?: () => boolean;
  toolSet: { tools: ClaudeCodeToolSpec[]; nativeTools: readonly string[] };
  nextToolSet?: { tools: ClaudeCodeToolSpec[]; nativeTools: readonly string[]; runs: ClaudeCodeRuns };
  runs: ClaudeCodeRuns;
  carried?: Message[];
  relaunched?: true;
  holds?: string;
  stale?: boolean;
};

type TurnRequest = {
  fastMode: boolean;
  model: Model<Api>;
  messages: Message[];
  systemPrompt: string;
  tools: ClaudeCodeToolSpec[];
  nativeTools: readonly string[];
  thinkingLevel: ModelThinkingLevel;
  prompt?: { text: string; images: ImageContent[] };
  steered?: Message[];
};

type Session = {
  piSessionId: string;
  binding: Binding;
  request?: TurnRequest;
  record?: ClaudeCodeSessionRecord;
  turn?: Turn;
  cliSessionId?: string;
  wakes?: Set<string>;
  closing?: true;
  lastSignAt?: number;
  hold?: "compacting" | "user";
  background?: readonly string[];
};

const ZERO_USAGE = (): Usage => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});

const asRecord = (value: unknown): Record<string, any> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, any>) : undefined;

const errorText = (error: unknown): string =>
  error instanceof Error && error.message.trim() ? error.message.trim() : String(error ?? "Claude Code failed.");

const CLI_FAILURE_MARKS: Readonly<Record<string, string>> = {
  CLAUDE_CODE_SPAWN_FAILED: "spawn-failed",
  CLAUDE_CODE_PROCESS_ENDED: "process-ended",
  CLAUDE_CODE_RESULT_ERROR: "result-error",
  ANTIGRAVITY_CLI_MODEL_RESTRICTION: "model-restriction",
  ANTIGRAVITY_CLI_EMPTY_RESULT: "empty-result",
  ANTIGRAVITY_CLI_IDLE_TIMEOUT: "idle-timeout",
  ANTIGRAVITY_CLI_RESULT_ERROR: "result-error",
  ANTIGRAVITY_CLI_TURN_FAILED: "warning",
  ANTIGRAVITY_CLI_SPAWN_FAILED: "spawn-failed",
  ANTIGRAVITY_CLI_PROCESS_ENDED: "process-ended",
  CLAUDE_CODE_EMPTY_RESULT: "empty-result",
  CLAUDE_CODE_COMPACTION_LOOP: "compaction-loop",
  CLAUDE_CODE_IDLE_TIMEOUT: "idle-timeout",
  CLAUDE_CODE_UNREACHABLE: "unreachable",
  CLAUDE_CODE_SESSION_LOST: "session-lost",
};

const markedError = (error: unknown, flavor: CliEngineFlavor = CLAUDE_CODE_FLAVOR): string => {
  const marked = knownMarkedError(error, flavor);
  if (engineFailureMarkOf(marked)) return marked;
  const code = (error as { code?: unknown })?.code;
  const reason = (typeof code === "string" && CLI_FAILURE_MARKS[code]) || "failed";
  return `[${flavor === ANTIGRAVITY_CLI_FLAVOR ? "antigravity" : "claude-code"}/${reason}] ${marked}`;
};

const knownMarkedError = (error: unknown, flavor: CliEngineFlavor = CLAUDE_CODE_FLAVOR): string => {
  const code = (error as { code?: unknown })?.code;
  const message = errorText(error);
  if (code === "CLAUDE_CODE_AUTH_REAUTH_REQUIRED") return `[claude-code/login-required] ${message}`;
  if (code === "CLAUDE_CODE_KEYCHAIN_UNREACHABLE") return `[claude-code/keychain-unreachable] ${message}`;
  if (code === "CLAUDE_CODE_USAGE_LIMIT") return `[claude-code/usage-limit] ${message}`;
  if (/Claude Code CLI executable was not found/i.test(message)) return `[claude-code/not-installed] ${message}`;
  if (code === "CLAUDE_CODE_CLI_UNUSABLE") return `[claude-code/cli-unusable] ${message}`;
  if (code === "ANTIGRAVITY_CLI_LOGIN_REQUIRED") return `[antigravity/login-required] ${message}`;
  if (code === "ANTIGRAVITY_CLI_USAGE_LIMIT") return `[antigravity/usage-limit] ${message}`;
  if (code === "CLAUDE_CODE_SAFEGUARD_BLOCK" || isSafeguardBlockText(message)) return markSafeguardBlock(flavor === ANTIGRAVITY_CLI_FLAVOR ? "antigravity" : "claude-code", message);
  return message;
};

const textOf = (content: string | readonly (TextContent | ImageContent | ThinkingContent | ToolCall)[]): string =>
  typeof content === "string"
    ? content
    : content
        .map((part) => (part.type === "text" ? part.text : ""))
        .filter((text) => text.length > 0)
        .join("\n\n");

const cliResultText = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content
          .map((part) => (asRecord(part)?.type === "text" && typeof asRecord(part)?.text === "string" ? (asRecord(part)!.text as string) : ""))
          .filter((text) => text.length > 0)
          .join("\n")
      : "";

const imagesOf = (content: Message["content"]): ImageContent[] =>
  typeof content === "string" ? [] : (content as { type: string }[]).filter((part): part is ImageContent => part.type === "image");

const holdsImageRef = (message: Message): boolean =>
  (message.role === "user" || message.role === "toolResult") && imagesOf(message.content).some((image) => isImageRef(image.data));

const hash = (value: string): string => createHash("sha256").update(value).digest("hex").slice(0, 32);

const messageKey = (message: Message): string | undefined => {
  switch (message.role) {
    case "system":
      return undefined;
    case "toolResult":
      return hash(`toolResult\0${message.toolCallId}`);
    case "user":
      return hash(`user\0${message.timestamp}\0${textOf(message.content)}\0${imagesOf(message.content).length}`);
    case "assistant": {
      if (message.responseId) return hash(`assistant\0${message.responseId}`);
      const calls = message.content.filter((part): part is ToolCall => part.type === "toolCall").map((call) => call.id);
      return hash(`assistant\0${message.timestamp}\0${textOf(message.content)}\0${calls.join(",")}`);
    }
  }
};

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}\n[...truncated]` : text);

const backgroundWakeText = (wake: ClaudeCodeBackgroundWake): string =>
  wake.tasks.every((task) => task.status === "stuck")
    ? [
        wake.tasks.length === 1
          ? "[wake: a command you left running in the background looks stuck.]"
          : `[wake: ${wake.tasks.length} commands you left running in the background look stuck.]`,
        "",
        ...wake.tasks.map((task) => `- ${task.summary}${task.outputFile ? `\n  Output: ${task.outputFile}` : ""}`),
        "",
        "You were resumed for this. Look at it, stop it or leave it running, and carry on with the work.",
      ].join("\n")
    : wake.tasks.every((task) => task.status === "stopped")
    ? [
        "[wake: background work you left running was stopped before it finished, so it will not report.]",
        "",
        ...wake.tasks.map((task) => `- ${task.summary}`),
        "",
        "You were resumed for this. If you were waiting on it, check directly whether what it was for has happened; if you still need to wait, start it again or schedule a check aimed at you.",
      ].join("\n")
    : [
        wake.tasks.every((task) => task.status === "event")
          ? "[wake: a monitor you left running in the background reported an event.]"
          : wake.tasks.length === 1
            ? "[wake: a command you left running in the background has finished.]"
            : `[wake: ${wake.tasks.length} commands you left running in the background have finished.]`,
        "",
        ...wake.tasks.map((task) => `- ${task.summary}${task.outputFile ? `\n  Output: ${task.outputFile}` : ""}`),
        "",
        "You were resumed for this. Continue the work that was waiting on it, or pass on what you found.",
      ].join("\n");

const dropsBuiltins = (from: { nativeTools: readonly string[] }, to: { nativeTools: readonly string[] }): boolean =>
  from.nativeTools.some((name) => !to.nativeTools.includes(name));

const toolSetKey = (set: { tools: readonly ClaudeCodeToolSpec[]; nativeTools: readonly string[] }): string =>
  JSON.stringify([set.nativeTools, set.tools.map((tool) => tool.name)]);

const TOOLS_MOVED_PROMPT = "Your tools changed; use the tools you have now and carry on with the task.";
const RUNS_MOVED_PROMPT = "Your model or reasoning setting changed between two steps. The user did not stop you or turn anything down; carry on with the task.";

const sameRuns = (left: ClaudeCodeRuns, right: ClaudeCodeRuns): boolean =>
  left.model === right.model && left.fastMode === right.fastMode && left.thinkingLevel === right.thinkingLevel;

const movedPrompt = (carried: readonly Message[] | undefined, toolsMoved: boolean): string => {
  const why = toolsMoved ? TOOLS_MOVED_PROMPT : RUNS_MOVED_PROMPT;
  const results = carried ? renderBounded(carried, REBUILD_MAX_CHARS) : "";
  return results
    ? `${why}\n\n<tool_results>\nWhat the calls you just made returned. They finished before the change; do not repeat them:\n\n${results}\n</tool_results>`
    : why;
};

const renderMessage = (message: Message): string | undefined => {
  switch (message.role) {
    case "system":
      return undefined;
    case "user": {
      const text = textOf(message.content).trim();
      const images = imagesOf(message.content).length;
      if (!text && images === 0) return undefined;
      const kept = isContextBoundary(message) ? text : clip(text, UPDATE_MAX_MESSAGE_CHARS);
      return `[user]\n${kept}${images ? `\n[${images} image(s)]` : ""}`;
    }
    case "assistant": {
      const said = textOf(message.content).trim();
      const text = said && isSilentReplyText(said) ? SILENT_REPLY_MARKER : said;
      const calls = message.content.filter((part): part is ToolCall => part.type === "toolCall");
      const lines = [
        ...(text ? [clip(text, UPDATE_MAX_MESSAGE_CHARS)] : []),
        ...calls.map((call) => `(called ${call.name} ${clip(JSON.stringify(call.arguments), 2_000)})`),
      ];
      return lines.length > 0 ? `[assistant]\n${lines.join("\n")}` : undefined;
    }
    case "toolResult":
      return `[${message.toolName} result${message.isError ? ", failed" : ""}]\n${clip(textOf(message.content), 4_000)}`;
  }
};

const renderBounded = (messages: readonly Message[], max: number): string => {
  const out: string[] = [];
  let size = 0;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const rendered = renderMessage(messages[index]!);
    if (!rendered) continue;
    if (size + rendered.length > max && out.length > 0) {
      out.push("[earlier conversation omitted]");
      break;
    }
    out.push(rendered);
    size += rendered.length;
  }
  return out.reverse().join("\n\n");
};

const trailingUsers = (messages: readonly Message[]): { start: number; users: Message[] } => {
  let start = messages.length;
  while (start > 0 && messages[start - 1]!.role === "user") start -= 1;
  return { start, users: messages.slice(start) };
};

type MarkedPart = { type: string; text?: string; stella?: { hidden?: boolean } };

const userWrote = (message: Message): boolean => {
  if (message.role !== "user" || isPiAgentInput(message as unknown as PiUserMessage)) return false;
  if (typeof message.content === "string") return message.content.trim().length > 0;
  return (message.content as readonly MarkedPart[]).some(
    (part) => !part.stella?.hidden && (part.type === "image" || (part.type === "text" && Boolean(part.text?.trim()))),
  );
};

const userPrompt = (users: readonly Message[]): { text: string; images: ImageContent[] } => ({
  text: users
    .map((message) => textOf(message.content).trim())
    .filter(Boolean)
    .join("\n\n"),
  images: users.flatMap((message) => imagesOf(message.content)),
});

const isContextBoundary = (message: Message): boolean => isPiCompactionBoundary(message) || isSafeguardContextBoundary(message);

const notResident = (message: Message): boolean => residentContextKind(message) === undefined;

const rebuildPrompt = (messages: readonly Message[], max = REBUILD_MAX_CHARS): { text: string; images: ImageContent[] } => {
  const { start, users } = trailingUsers(messages);
  const earlier = messages.slice(0, start);
  const resident = residentContextAsOf(earlier) ?? "";
  const history = renderBounded(earlier.filter(notResident), max);
  const request = userPrompt(users);
  const text = [
    resident,
    history
      ? `<conversation_history>\nThe conversation so far, for reference; it already happened.\n\n${history}\n</conversation_history>`
      : "",
    request.text || (users.length === 0 ? "Continue from where the conversation left off." : ""),
  ]
    .filter(Boolean)
    .join("\n\n");
  return { text, images: request.images };
};

const hydratedPrompt = (users: readonly Message[]): { text: string; images: ImageContent[] } => {
  const request = userPrompt(users);
  return { text: request.text || "Continue from where the conversation left off.", images: request.images };
};

/**
 * Which turns keep their thinking in a session written for `alias`: Claude
 * Code's own, on the model the alias runs now, whose signatures that model
 * verifies. Another engine's or another model's thinking is left out.
 */
const thinkingOn = (messages: readonly Message[], alias: string, resolved: string | undefined) => {
  const claudeCode = (message: AssistantMessage) =>
    message.provider === CLAUDE_CODE_PROVIDER_ID || message.api === CLAUDE_CODE_API || message.api === CLOUD_CLAUDE_CODE_API;
  const current =
    resolved ??
    messages.findLast(
      (message): message is AssistantMessage =>
        message.role === "assistant" && claudeCode(message) && message.model === alias && Boolean(message.responseModel),
    )?.responseModel;
  return (message: AssistantMessage): boolean =>
    claudeCode(message) && (current && message.responseModel ? message.responseModel === current : message.model === alias);
};

/**
 * The CLI runs a prompt that opens with `/` as one of its commands. Only the
 * user's own message may do that; anything else (an agent's report, a wake,
 * a carried update) is read as text.
 */
const commandSafe = (text: string, from: readonly Message[]): string =>
  text.startsWith("/") && !(from.length > 0 && from.every(userWrote)) ? ` ${text}` : text;

export const CLAUDE_CODE_SESSION_LOST = "CLAUDE_CODE_SESSION_LOST";

const sessionLost = (error: unknown): boolean => (error as { code?: unknown } | undefined)?.code === CLAUDE_CODE_SESSION_LOST;


const RESTART_MARKS = ["was interrupted and may have partially run", "Stella restarted before Claude Code finished it"];

const cutByRestart = (message: Message): boolean =>
  message.role === "toolResult" && RESTART_MARKS.some((mark) => textOf(message.content).includes(mark));

/**
 * Claude Code writes its own record of the interruption into the session when Stella stops it mid-step: "The user
 * doesn't want to proceed with this tool use… STOP what you are doing and wait for the user", "[Request interrupted
 * by user]", "No response requested." Read as written, a resumed task stops and reports that the user turned it
 * down, though nobody did. The resume says what really happened.
 */
const RESUMED_AFTER_RESTART =
  "Stella stopped while you were in the middle of this step (an update, a restart or a crash on this computer) and has picked your task back up. Nobody stopped you or turned anything down: notes in your history that the user rejected a tool use, interrupted the request, or that no response was requested come from that restart, not from the user. A call marked interrupted was cut off and may have partly run: run it again when that is safe, otherwise first check what it already did. Calls with results finished; don't repeat those. What happened since:";

const RESUMED_NOTHING_SINCE =
  "Stella stopped while you were in the middle of this step (an update, a restart or a crash on this computer) and has picked your task back up. Nobody stopped you or turned anything down: notes in your history that the user rejected a tool use, interrupted the request, or that no response was requested come from that restart, not from the user. If a command was cut off, run it again when that is safe, otherwise first check what it already did.";

const cutPrompt = (cut: StepCutCause | undefined): string => (cut ? STEP_CUTS[cut].prompt : "");

const deltaPrompt = (
  delta: readonly Message[],
  context?: string,
  cut?: StepCutCause,
): { text: string; images: ImageContent[] } => {
  const { start, users } = trailingUsers(delta);
  const before = delta.slice(0, start);
  const resident = context ?? userPrompt(before.filter((message) => !notResident(message))).text;
  const rest = before.filter(notResident);
  const request = userPrompt(users);
  const interrupted = rest.some((message) => message.role === "toolResult");
  const restarted = cut === "restart" || (cut === undefined && rest.some(cutByRestart));
  const said = cutPrompt(cut);
  const update = rest.length > 0 ? renderBounded(rest, REBUILD_MAX_CHARS) : "";
  const text = [
    resident,
    update
      ? `<conversation_updates>\n${
          restarted
            ? RESUMED_AFTER_RESTART
            : said
              ? `${said} What happened since; calls with results finished, so don't repeat those:`
            : interrupted
              ? "Your previous step ended. What happened since, including the results of the tool calls you made; do not repeat them:"
              : "What happened in this conversation since you last saw it:"
        }\n\n${update}\n</conversation_updates>`
      : "",
    update || cut === "user-stop" ? "" : restarted ? (users.length === 0 ? RESUMED_NOTHING_SINCE : "") : said,
    request.text || (users.length === 0 ? "Continue the task from here." : ""),
  ]
    .filter(Boolean)
    .join("\n\n");
  return { text, images: request.images };
};

const toolSpec = (tool: { name: string; description: string; parameters: unknown }): ClaudeCodeToolSpec => ({
  name: tool.name,
  description: tool.description,
  parameters: (asRecord(tool.parameters) ?? { type: "object", properties: {} }) as Record<string, unknown>,
});

const thinkingLevelOf = (options: SimpleStreamOptions | undefined): ModelThinkingLevel =>
  (options?.reasoning as ModelThinkingLevel | undefined) ?? "off";

export type ClaudeCodeEngineOptions = {
  transport: ClaudeCodeTransport;
  flavor?: CliEngineFlavor;
  sessions: ClaudeCodeSessionStore;
  builtins?: "here" | "never";
  resolveModel?(alias: string): string | undefined;
  reportedContextWindow?(model: string): number | undefined;
  report?(error: unknown): void;
};

export type ClaudeCodeEngine = ReturnType<typeof createClaudeCodeEngine>;

export function createClaudeCodeEngine(options: ClaudeCodeEngineOptions) {
  const flavor = options.flavor ?? CLAUDE_CODE_FLAVOR;
  const report = options.report ?? ((error: unknown) => console.error(`[${flavor.extensionName}]`, error));

  const withImageBytes = async (messages: readonly Message[]): Promise<readonly Message[]> => {
    const inline = options.transport.inlineImages?.bind(options.transport);
    if (!inline || !messages.some(holdsImageRef)) return messages;
    return await Promise.all(
      messages.map(async (message) => {
        if (!holdsImageRef(message)) return message;
        try {
          return { ...message, content: [...(await inline(message.content as readonly (TextContent | ImageContent)[]))] } as Message;
        } catch (error) {
          report(error);
          return message;
        }
      }),
    );
  };
  const sessions = new Map<string, Session>();
  const calls = new Map<string, CallRecord>();
  const nativeResults = new Map<string, NativeResult>();
  const nativeWaiters = new Map<string, Set<(result: NativeResult) => void>>();
  const statusListeners = new Set<(session: ClaudeCodeSessionRef, status: ClaudeCodeStatus) => void>();
  const wakeListeners = new Set<(session: ClaudeCodeSessionRef, wake: { key: string; text: string }) => void>();
  const compactionListeners = new Set<
    (session: ClaudeCodeSessionRef, compaction: ClaudeCodeCompaction, conversation: ConversationId) => void
  >();
  const modelIds = new Set<string>(flavor.modelAliases);
  let providerListener: ((provider: Provider) => void) | undefined;

  const model = (id: string): Model<Api> =>
    ({
      id,
      name: id === "default" ? flavor.label : `${flavor.label} · ${id}`,
      api: flavor.api,
      provider: flavor.providerId,
      baseUrl: "",
      reasoning: true,
      input: ["text", "image"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: CLAUDE_CODE_CONTEXT_WINDOW,
      maxTokens: CLAUDE_CODE_MAX_TOKENS,
    }) as Model<Api>;

  const speedOf = (id: string) => flavor === CLAUDE_CODE_FLAVOR ? splitFastMode(id) : { reference: id, fastMode: false };

  const windowOf = (key: string): number => {
    const id = speedOf(key).reference;
    const resolved = options.resolveModel?.(id) ?? id;
    return options.reportedContextWindow?.(resolved) ?? options.reportedContextWindow?.(id) ?? flavor.contextWindow(resolved);
  };

  const handoffRebuildMax = (id: string): number =>
    Math.max(REBUILD_MAX_CHARS, Math.min(REBUILD_HANDOFF_MAX_CHARS, windowOf(id) * 2));

  const roleWindowOf = (role: ClaudeCodeRole, id: string): number => {
    const window = windowOf(id);
    return flavor === CLAUDE_CODE_FLAVOR ? Math.min(window, claudeCodeAutoCompactWindow(role)) : window;
  };

  const compactionWindowOf = (session: ClaudeCodeSessionRef, id: string): number => roleWindowOf(session.role, id);

  const settleNative = (toolUseId: string, result: NativeResult) => {
    const call = calls.get(toolUseId);
    if (call) call.settled = true;
    const waiters = nativeWaiters.get(toolUseId);
    if (waiters) {
      nativeWaiters.delete(toolUseId);
      for (const resolve of waiters) resolve(result);
      return;
    }
    nativeResults.set(toolUseId, result);
  };

  const push = (turn: Turn, item: QueueItem) => {
    turn.queue.push(item);
    const wake = turn.wake;
    turn.wake = undefined;
    wake?.();
  };

  const saveRecord = async (session: Session) => {
    const record = session.record;
    if (!record) return;
    if (record.seen.length > SEEN_LIMIT) record.seen.splice(0, record.seen.length - SEEN_LIMIT);
    await options.sessions.write(session.piSessionId, record).catch(report);
  };

  const noteSeen = (session: Session, messages: readonly Message[]) => {
    const record = (session.record ??= { seen: [] });
    for (const message of messages) {
      const key = messageKey(message);
      if (key && !record.seen.includes(key)) record.seen.push(key);
      if (key && isContextBoundary(message)) record.boundary = key;
      const undelivered = key ? (record.undelivered?.indexOf(key) ?? -1) : -1;
      if (undelivered >= 0) record.undelivered!.splice(undelivered, 1);
    }
    if (record.undelivered?.length === 0) delete record.undelivered;
  };

  const emitStatus = (ref: ClaudeCodeSessionRef, status: ClaudeCodeStatus) => {
    for (const listener of statusListeners) {
      try {
        listener(ref, status);
      } catch (error) {
        report(error);
      }
    }
  };

  const bindingOf = async (
    conversationId: string,
    api: HookApi,
    context: Context,
  ): Promise<{ piSessionId: string; binding: Binding; model: string } | undefined> => {
    const agent = await api.snapshot(AgentDoc, api.conversationId, context);
    if (agent?.model?.provider !== flavor.providerId) return undefined;
    const identity = await api.snapshot(ProviderDoc, api.conversationId, context);
    if (!identity?.sessionId) return undefined;
    const role = await api.snapshot(StellaAgentDoc, api.conversationId, context);
    const threadId = role?.agentType === "general" ? role.threadId : undefined;
    return {
      piSessionId: identity.sessionId,
      model: agent.model.modelId,
      binding: {
        session: {
          conversationId,
          ...(threadId ? { threadId } : {}),
          role: role?.agentType === "general" ? "worker" : "orchestrator",
          sessionKey: threadId ? `${conversationId}:${threadId}` : conversationId,
          ...(agent.cwd ? { cwd: agent.cwd } : {}),
        },
        builtinsOff: options.builtins === "never",
        piConversationId: api.conversationId,
        ...(role?.cut ? { cut: role.cut } : {}),
      },
    };
  };

  const compactWithCli = async (
    binding: Binding,
    model: string,
    messages: readonly Message[],
    instructions: string | undefined,
    signal?: AbortSignal,
  ): Promise<string | undefined> => {
    const hydrate = options.transport.hydrate;
    if (!hydrate) return undefined;
    const ref: ClaudeCodeSessionRef = {
      ...binding.session,
      sessionKey: `${binding.session.sessionKey}:compact:${crypto.randomUUID()}`,
      ephemeral: true,
    };
    const written = await withImageBytes(withResidentContext(messages));
    const sessionId = await hydrate(ref, (meta) => claudeCodeTranscript(written, meta, sameToolName));
    if (!sessionId) return undefined;
    const prompt = `/compact ${instructions ?? ""}`.trim();
    let summary: string | undefined;
    try {
      await options.transport.runTurn({
        session: ref,
        resumeSessionId: sessionId,
        model: speedOf(model).reference,
        fastMode: speedOf(model).fastMode,
        thinkingLevel: "off",
        systemPrompt: "",
        prompt,
        images: [],
        resumeFallbackPrompt: prompt,
        tools: [],
        nativeTools: [],
        signal: signal ?? new AbortController().signal,
        executeTool: async () => ({ content: [{ type: "text", text: "No tools run while compacting." }], isError: true }),
        onEvent: () => {},
        onNativeToolEnd: () => {},
        onStatus: (status) => emitStatus(binding.session, status),
        onSessionId: () => {},
        onCompaction: (compaction) => {
          summary = compaction.summary;
        },
        control: () => {},
        toolSetAfterStep: () => undefined,
        onBackgroundWake: () => {},
        backgroundWake: false,
        quiet: true,
        compact: true,
      });
    } finally {
      options.transport.close?.(ref);
    }
    return summary;
  };

  const handoffNotes = async (
    session: Session,
    modelInfo: Model<Api>,
    request: Pick<TurnRequest, "systemPrompt" | "tools" | "nativeTools" | "thinkingLevel" | "fastMode">,
    conversation: readonly Message[],
    signal: AbortSignal | undefined,
  ): Promise<string> => {
    const ask = textOf(conversation.at(-1)!.content as Parameters<typeof textOf>[0]);
    const prior = conversation.slice(0, -1);
    session.record ??= (await options.sessions.read(session.piSessionId).catch(() => undefined)) ?? { seen: [] };
    const held = session.cliSessionId ?? session.record.cliSessionId;
    const ref: ClaudeCodeSessionRef = {
      ...session.binding.session,
      sessionKey: `${session.binding.session.sessionKey}:handoff:${crypto.randomUUID()}`,
      ephemeral: true,
    };
    const hydrate = options.transport.hydrate;
    const written = hydrate
      ? async () =>
          await withImageBytes(prior)
            .then((ready) =>
              hydrate(ref, (meta) =>
                claudeCodeTranscript(ready, meta, sameToolName, thinkingOn(prior, modelInfo.id, options.resolveModel?.(modelInfo.id))),
              ),
            )
            .catch((error: unknown) => {
            report(error);
            return undefined;
          })
      : undefined;
    const rebuilt = rebuildPrompt(conversation, handoffRebuildMax(modelInfo.id));
    const fitted = fitCodeDescriptionForClaudeCode(request.tools, request.systemPrompt);
    const run = async (resumeSessionId: string | undefined, fork: boolean): Promise<string> => {
      const rebuiltOnly = resumeSessionId === undefined;
      let reached = false;
      const result = await options.transport.runTurn({
        session: ref,
        ...(resumeSessionId ? { resumeSessionId } : {}),
        ...(fork ? { fork: true as const } : {}),
        textOnly: true,
        model: modelInfo.id,
        fastMode: request.fastMode,
        thinkingLevel: request.thinkingLevel,
        systemPrompt: fitted.systemPrompt,
        prompt: rebuiltOnly ? rebuilt.text : ask,
        images: [],
        resumeFallbackPrompt: rebuilt.text,
        ...(written
          ? {
              reseed: async () => {
                const sessionId = await written();
                return sessionId ? { sessionId, prompt: ask } : undefined;
              },
            }
          : {}),
        tools: rebuiltOnly ? [] : fitted.tools,
        nativeTools: rebuiltOnly ? [] : request.nativeTools,
        signal: signal ?? new AbortController().signal,
        executeTool: async () => {
          reached = true;
          return {
            content: [{ type: "text", text: "No tools run while writing handoff notes; reply with the notes as text." }],
            isError: true,
          };
        },
        onEvent: (event) => {
          if (startsTool(event)) reached = true;
        },
        onNativeToolEnd: () => {
          reached = true;
        },
        onStatus: () => {},
        onSessionId: () => {},
        onCompaction: () => {},
        control: () => {},
        toolSetAfterStep: () => undefined,
        onBackgroundWake: () => {},
        backgroundWake: false,
        quiet: true,
      });
      if (rebuiltOnly && reached) throw new Error("The handoff notes run reached for a tool instead of writing notes.");
      return result.text;
    };
    try {
      const forkable =
        options.transport.forks === true &&
        held !== undefined &&
        (!options.transport.prepareFork ||
          (await options.transport.prepareFork(ref, held).catch((error: unknown) => {
            report(error);
            return false;
          })));
      if (forkable) {
        try {
          return await run(held, true);
        } catch (error) {
          if (signal?.aborted || (error as { forkUnavailable?: unknown } | undefined)?.forkUnavailable !== true) throw error;
          report(error);
          options.transport.close?.(ref);
        }
      }
      return await run(await written?.(), false);
    } finally {
      options.transport.close?.(ref);
    }
  };

  const holdUndelivered = (session: Session, messages: readonly Message[]) => {
    if (messages.length === 0) return;
    const record = (session.record ??= { seen: [] });
    for (const message of messages) {
      const key = messageKey(message);
      if (!key) continue;
      const seenAt = record.seen.indexOf(key);
      if (seenAt >= 0) record.seen.splice(seenAt, 1);
      if (!record.undelivered?.includes(key)) (record.undelivered ??= []).push(key);
    }
    void saveRecord(session);
  };

  const finish = (turn: Turn, outcome: Turn["outcome"]) => {
    if (turn.done) return;
    turn.done = true;
    turn.outcome = outcome;
    if (turn.session.turn === turn) delete turn.session.hold;
    const record = turn.session.record;
    if (record?.open && !turn.session.closing) {
      delete record.open;
      void saveRecord(turn.session);
    }
    turn.settle();
    for (const [id, record] of calls) {
      if (record.turn !== turn) continue;
      if (record.native) {
        if (!nativeResults.has(id)) settleNative(id, { text: `${flavor.label} stopped before this call finished.`, isError: true });
        continue;
      }
      calls.delete(id);
    }
    turn.waiting.clear();
    reconsiderGates(turn);
    push(turn, { kind: "end" });
  };

  const abortTurn = (turn: Turn | undefined, reason: string, cause?: StepCutCause) => {
    if (!turn || turn.done) return;
    const record = turn.session.record;
    if (record && !turn.abort.signal.aborted && !turn.session.closing) {
      record.cut = cause ? { cause } : {};
      void saveRecord(turn.session);
    }
    turn.abort.abort(new Error(reason));
  };

  const deliver = (turn: Turn, toolUseId: string, outcome: ClaudeCodeToolOutcome) => {
    const waiting = turn.waiting.get(toolUseId);
    if (waiting) {
      turn.waiting.delete(toolUseId);
      waiting(outcome);
    } else {
      turn.early.set(toolUseId, outcome);
    }
  };

  const builtinWaits = (turn: Turn, toolUseId: string): boolean => {
    for (const [id, record] of calls) {
      if (id !== toolUseId && record.turn === turn && record.native && !nativeResults.has(id)) return true;
    }
    return false;
  };

  const reconsiderGates = (turn: Turn) => {
    for (const gate of [...turn.gates]) gate();
  };

  const noteRefusals = (turn: Turn, event: Record<string, unknown>) => {
    const content = asRecord(event.message)?.content;
    if (!Array.isArray(content)) return;
    let changed = false;
    for (const raw of content) {
      const block = asRecord(raw);
      if (block?.type !== "tool_result" || typeof block.tool_use_id !== "string") continue;
      if (turn.claimed.has(block.tool_use_id) || turn.refused.has(block.tool_use_id)) continue;
      turn.refused.set(block.tool_use_id, cliResultText(block.content) || `${flavor.label} did not run this call.`);
      changed = true;
    }
    if (changed) reconsiderGates(turn);
  };

  // Claude Code can give up on a Stella call without telling Stella's server
  // (its MCP idle watchdog sends no cancel and leaves the request open), and
  // writes its own error result instead. A result for a call Stella is still
  // running means exactly that: stop the call, so its work (a code cell, a wait)
  // ends and the calls queued behind it run.
  const abandonWaiting = (turn: Turn, toolUseId: string, reason: string) => {
    const waiting = turn.waiting.get(toolUseId);
    if (!waiting) return;
    turn.waiting.delete(toolUseId);
    abandonToolCall(toolUseId, new Error(reason));
    waiting({ content: [{ type: "text", text: "The call was canceled." }], isError: true });
  };

  const noteAbandoned = (turn: Turn, event: Record<string, unknown>) => {
    const content = asRecord(event.message)?.content;
    if (!Array.isArray(content)) return;
    for (const raw of content) {
      const block = asRecord(raw);
      if (block?.type !== "tool_result" || typeof block.tool_use_id !== "string") continue;
      if (!turn.waiting.has(block.tool_use_id)) continue;
      const said = cliResultText(block.content).trim().slice(0, 300);
      abandonWaiting(turn, block.tool_use_id, `${flavor.label} stopped waiting for this call${said ? ` (${said})` : ""}, so Stella stopped it.`);
    }
  };

  const cliRuns = (turn: Turn, toolUseId: string, name: string, context: Context): Promise<string | undefined> =>
    new Promise((resolve) => {
      const signal = context.abortSignal;
      const gate = (): boolean => {
        let verdict: { run: true } | { refused: string } | undefined;
        if (turn.claimed.has(toolUseId)) verdict = { run: true };
        else if (turn.refused.has(toolUseId)) verdict = { refused: `${flavor.label} did not run ${name}; it answered: ${turn.refused.get(toolUseId)}` };
        else if (turn.done) verdict = { refused: `${flavor.label} ended its step without running ${name}, so it did not run.` };
        else if (signal?.aborted) verdict = { refused: "Stopped." };
        else if ([...turn.waiting.keys()].some((id) => id !== toolUseId)) verdict = { run: true };
        if (!verdict) return false;
        turn.gates.delete(gate);
        signal?.removeEventListener("abort", gate);
        resolve("run" in verdict ? undefined : verdict.refused);
        return true;
      };
      if (gate()) return;
      turn.gates.add(gate);
      signal?.addEventListener("abort", gate, { once: true });
    });

  const toolSetFor = (binding: Binding, tools: readonly { name: string; description: string; parameters: unknown }[]) => {
    const offered = new Set(tools.map((tool) => tool.name));
    const catalog = tools.filter((tool) => !flavor.engineOnlyTools.includes(tool.name)).map(toolSpec);
    if (!offered.has("web")) for (const name of flavor.webTools) offered.delete(name);
    const set = flavor.toolSet({
      role: binding.session.role,
      catalog,
      builtinsOff: binding.builtinsOff,
    });
    if (binding.session.role === "worker") return { tools: set.tools, nativeTools: [] };
    const nativeTools = flavor === CLAUDE_CODE_FLAVOR ? set.nativeTools.filter((name) => offered.has(name)) : set.nativeTools;
    return { tools: set.tools, nativeTools };
  };

  const startTurn = async (
    session: Session,
    request: TurnRequest,
    relaunched = false,
    signal?: AbortSignal,
  ): Promise<Turn> => {
    const binding = session.binding;
    await options.transport.preflight?.(binding.session);
    session.record ??= (await options.sessions.read(session.piSessionId).catch(() => undefined)) ?? { seen: [] };
    const record = session.record;
    const noted = binding.cut && record.openedAt !== undefined && binding.cut.at >= record.openedAt ? binding.cut.cause : undefined;
    const asked = trailingUsers(request.messages).users.some((message) => asksForSwitch(textOf(message.content)));
    const cut: StepCutCause | undefined = relaunched
      ? undefined
      : record.cut
        ? (record.cut.cause ?? noted ?? (asked ? "model-switch" : "unknown"))
        : record.open === true
          ? noted === "user-stop" || noted === "stopped" || noted === "starter-stop"
            ? noted
            : "restart"
          : undefined;
    const conversation = request.messages.filter((message) => message.role !== "system");
    const held = session.cliSessionId ?? record.cliSessionId;
    let lastReplyAt = -1;
    for (let index = conversation.length - 1; index >= 0; index -= 1) {
      const message = conversation[index]!;
      if (message.role === "assistant" && textOf(message.content).trim()) {
        lastReplyAt = index;
        break;
      }
    }
    const lastReply = lastReplyAt >= 0 ? textOf(conversation[lastReplyAt]!.content) : undefined;
    const resumed: { sessionId?: string; restored?: boolean } = options.transport.resume
      ? await options.transport
          .resume(binding.session, { ...(held ? { held } : {}), ...(lastReply !== undefined ? { lastReply } : {}) })
          .catch((error: unknown) => {
            report(error);
            return held ? { sessionId: held } : {};
          })
      : held
        ? { sessionId: held }
        : {};
    const resumeSessionId = resumed.sessionId;
    if (resumeSessionId && resumed.restored) {
      record.seen = [];
      delete record.context;
      delete record.boundary;
      noteSeen(session, conversation.slice(0, lastReplyAt + 1));
    }
    let seenAt = -1;
    if (resumeSessionId) {
      const seen = new Set(record.seen);
      for (let index = conversation.length - 1; index >= 0; index -= 1) {
        const key = messageKey(conversation[index]!);
        if (key && seen.has(key)) {
          seenAt = index;
          break;
        }
      }
    }
    const { users: arrived } = trailingUsers(conversation);
    const wakes = session.wakes;
    const backgroundWake =
      !request.prompt && arrived.length > 0 && arrived.every((message) => wakes?.has(textOf(message.content).trim()) === true);
    if (backgroundWake) for (const message of arrived) wakes?.delete(textOf(message.content).trim());
    const steering = request.prompt && resumeSessionId;
    const resumedDelta = !steering && resumeSessionId && seenAt >= 0 ? conversation.slice(seenAt + 1) : undefined;
    const boundaryAt = conversation.findLastIndex(isContextBoundary);
    const boundary = boundaryAt >= 0 ? messageKey(conversation[boundaryAt]!) : undefined;
    const boundaryNew = boundary !== undefined && boundary !== record.boundary && !record.seen.includes(boundary);
    const priorBoundary = record.boundary;
    const deferBoundary = boundaryNew && (session.background?.length ?? 0) > 0;
    const foreign =
      options.transport.hydrate !== undefined &&
      resumedDelta !== undefined &&
      (resumedDelta.some((message) => message.role === "assistant" && message.stopReason !== "aborted" && message.stopReason !== "error") ||
        (boundaryNew && !deferBoundary));
    const startedOver =
      !steering &&
      resumeSessionId !== undefined &&
      (seenAt < 0 || options.transport.hydrate === undefined) &&
      boundaryNew &&
      !deferBoundary;
    const delta = foreign || startedOver ? undefined : resumedDelta;
    const rebuild = rebuildPrompt(conversation, boundaryAt >= 0 ? handoffRebuildMax(request.model.id) : REBUILD_MAX_CHARS);
    if (startedOver) {
      record.seen = [];
      delete record.undelivered;
      delete record.cliSessionId;
      delete session.cliSessionId;
      options.transport.close?.(binding.session);
    }
    const resumable = startedOver ? undefined : resumeSessionId;
    const baselineAt = conversation.findLastIndex((message) => residentContextKind(message) === "baseline");
    const baseline = baselineAt >= 0 ? messageKey(conversation[baselineAt]!) : undefined;
    const missed =
      delta && baseline !== undefined && baseline !== record.context && baselineAt <= seenAt
        ? residentContextAsOf(conversation.slice(0, conversation.length - trailingUsers(delta).users.length))
        : undefined;
    const given = steering ? (request.steered ?? []) : (delta ?? trailingUsers(conversation).users);
    const givenKeys = new Set(given.map(messageKey));
    const undelivered = new Set(record.undelivered ?? []);
    const carried = conversation.filter((message) => {
      const key = messageKey(message);
      return message.role === "user" && key !== undefined && undelivered.has(key) && !givenKeys.has(key);
    });
    const promptAt = trailingUsers(conversation).start;
    const hydrate = async (): Promise<string | undefined> => {
      const transport = options.transport;
      if (promptAt === 0 || !transport.hydrate) return undefined;
      const sessionId = await withImageBytes(conversation.slice(0, promptAt))
        .then((earlier) =>
          transport.hydrate!(binding.session, (meta) =>
            claudeCodeTranscript(
              earlier,
              meta,
              sameToolName,
              thinkingOn(conversation, request.model.id, options.resolveModel?.(request.model.id)),
            ),
          ),
        )
        .catch((error: unknown) => {
          report(error);
          return undefined;
        });
      if (!sessionId) return undefined;
      record.seen = [];
      delete record.boundary;
      delete record.undelivered;
      noteSeen(session, conversation.slice(0, promptAt));
      if (baseline !== undefined) record.context = baseline;
      record.cliSessionId = sessionId;
      session.cliSessionId = sessionId;
      await saveRecord(session);
      return sessionId;
    };
    const hydrated = !steering && !delta ? await hydrate() : undefined;
    const cutNote = cut === "user-stop" || cut === "between-steps" ? "" : cutPrompt(cut);
    const afterCut = (prompt: { text: string; images: ImageContent[] }) =>
      cutNote ? { ...prompt, text: `${cutNote}\n\n${prompt.text}` } : prompt;
    const asks = steering
      ? request.prompt!
      : delta
        ? deltaPrompt(delta, missed, cut)
        : afterCut(hydrated ? hydratedPrompt(conversation.slice(promptAt)) : rebuild);
    if (hydrated) carried.length = 0;
    const before = userPrompt(carried);
    const joined =
      carried.length > 0
        ? { text: [before.text, asks.text].filter(Boolean).join("\n\n"), images: [...before.images, ...asks.images] }
        : asks;
    const opening = [...carried, ...(steering ? (request.steered ?? []) : trailingUsers(delta ?? conversation).users)];
    const prompt = { ...joined, text: commandSafe(joined.text, opening) };
    const abort = new AbortController();
    let settle = () => {};
    const settled = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const turn: Turn = {
      id: crypto.randomUUID(),
      session,
      abort,
      done: false,
      settled,
      settle,
      queue: [],
      callIds: new Set(),
      prompted: deferBoundary ? conversation.filter((_, index) => index !== boundaryAt) : conversation,
      ...(!steering && !backgroundWake && baseline !== undefined ? { context: baseline } : {}),
      unsent: [],
      waiting: new Map(),
      early: new Map(),
      claimed: new Set(),
      refused: new Map(),
      gates: new Set(),
      toolSet: { tools: request.tools, nativeTools: request.nativeTools },
      runs: runsOf(request),
      ...(relaunched ? { relaunched: true as const } : {}),
    };
    const holds = boundaryNew && (deferBoundary || steering) ? priorBoundary : boundary;
    if (holds !== undefined) turn.holds = holds;
    if (holds !== boundary) turn.stale = true;
    session.turn = turn;
    session.lastSignAt = performance.now();
    if (!relaunched) {
      record.open = true;
      record.openedAt = Date.now();
      void saveRecord(session);
    }
    const answered = () => {
      if (!turn.prompted) return;
      if (!abort.signal.aborted) delete record.cut;
      noteSeen(session, turn.prompted);
      turn.prompted = undefined;
      if (turn.context !== undefined) session.record!.context = turn.context;
      void saveRecord(session);
    };
    const fitted = fitCodeDescriptionForClaudeCode(request.tools, request.systemPrompt);
    if (signal?.aborted) {
      abort.abort(new Error("Stopped."));
      finish(turn, { ok: false, error: new Error("Stopped.") });
      return turn;
    }
    void options.transport
      .runTurn({
        session: binding.session,
        ...((hydrated ?? resumable) ? { resumeSessionId: hydrated ?? resumable } : {}),
        model: request.model.id,
        fastMode: request.fastMode,
        thinkingLevel: request.thinkingLevel,
        systemPrompt: fitted.systemPrompt,
        prompt: prompt.text,
        images: prompt.images,
        resumeFallbackPrompt: commandSafe(rebuild.text, trailingUsers(conversation).users),
        resumeFallbackImages: rebuild.images,
        ...(options.transport.hydrate
          ? {
              reseed: async () => {
                const sessionId = await hydrate();
                if (!sessionId) return undefined;
                const users = conversation.slice(promptAt);
                return { sessionId, prompt: commandSafe(hydratedPrompt(users).text, users) };
              },
            }
          : {}),
        tools: fitted.tools,
        nativeTools: request.nativeTools,
        signal: abort.signal,
        ...(cut ? { cut } : {}),
        backgroundWake,
        quiet: !conversation.slice(lastReplyAt + 1).some(userWrote),
        onBackgroundTasks: (tasks) => {
          session.background = tasks.map((task) => task.description.trim() || task.id);
        },
        onBackgroundWake: (wake) => {
          const text = backgroundWakeText(wake);
          (session.wakes ??= new Set()).add(text.trim());
          const ref = session.binding.session;
          for (const listener of wakeListeners) {
            try {
              listener(ref, { key: `${ref.sessionKey}:${wake.id}`, text });
            } catch (error) {
              report(error);
            }
          }
        },
        executeTool: (toolUseId, _name, _args, signal) =>
          new Promise<ClaudeCodeToolOutcome>((resolve) => {
            turn.claimed.add(toolUseId);
            const early = turn.early.get(toolUseId);
            if (early) {
              turn.early.delete(toolUseId);
              resolve(early);
              reconsiderGates(turn);
              return;
            }
            // The signal outlives the call by hours, and a listener left on it would keep the result, pictures and all.
            const settle = (outcome: ClaudeCodeToolOutcome) => {
              signal?.removeEventListener("abort", abandon);
              resolve(outcome);
            };
            const abandon = () => {
              if (turn.waiting.get(toolUseId) === settle) abandonWaiting(turn, toolUseId, `${flavor.label} canceled this call, so Stella stopped it.`);
            };
            turn.waiting.set(toolUseId, settle);
            if (!signal?.aborted) signal?.addEventListener("abort", abandon, { once: true });
            reconsiderGates(turn);
            if (signal?.aborted) abandon();
          }),
        onEvent: (event) => {
          if (turn.done) return;
          session.lastSignAt = performance.now();
          if (event.type === "stream_event") answered();
          if (event.type === "user") {
            noteRefusals(turn, event as Record<string, unknown>);
            noteAbandoned(turn, event as Record<string, unknown>);
          }
          push(turn, { kind: "event", event: event as Record<string, any> });
        },
        onNativeToolEnd: ({ toolUseId, result, isError }) => {
          settleNative(toolUseId, { text: result, isError });
        },
        onStatus: (status) => {
          session.lastSignAt = performance.now();
          if (status.state === "compacting") session.hold = "compacting";
          else if (status.state === "usage-limit" || status.state === "login-required") session.hold = "user";
          else delete session.hold;
          for (const listener of statusListeners) {
            try {
              listener(binding.session, status);
            } catch (error) {
              report(error);
            }
          }
        },
        onCompaction: (compaction) => {
          for (const listener of compactionListeners) {
            try {
              listener(session.binding.session, compaction, session.binding.piConversationId);
            } catch (error) {
              report(error);
            }
          }
        },
        onPromptAccepted: answered,
        onSessionId: (sessionId) => {
          session.cliSessionId = sessionId;
          if (record.cliSessionId !== sessionId) {
            record.cliSessionId = sessionId;
            void saveRecord(session);
          }
        },
        control: ({ inject, endStep }) => {
          turn.inject = inject;
          turn.endStep = endStep;
        },
        toolSetAfterStep: () => {
          const next = turn.nextToolSet;
          if (!next) return undefined;
          const carried = turn.carried;
          turn.nextToolSet = undefined;
          turn.carried = undefined;
          const toolsMoved = toolSetKey(turn.toolSet) !== toolSetKey(next);
          turn.toolSet = next;
          turn.runs = next.runs;
          return { ...next, prompt: movedPrompt(carried, toolsMoved) };
        },
      })
      .then(
        (result) => {
          answered();
          session.cliSessionId = result.sessionId;
          record.cliSessionId = result.sessionId;
          void saveRecord(session);
          finish(turn, { ok: true, text: result.text });
        },
        (error: unknown) => finish(turn, { ok: false, error }),
      );
    return turn;
  };

  const consumeRound = async (
    first: Turn,
    out: AssistantMessageEventStream,
    modelInfo: Model<Api>,
    signal: AbortSignal | undefined,
  ): Promise<void> => {
    let turn = first;
    const output: AssistantMessage & { planUsage?: PlanUsage } = {
      role: "assistant",
      content: [],
      api: modelInfo.api,
      provider: modelInfo.provider,
      model: modelInfo.id,
      responseId: `claude-code:${turn.id}:${crypto.randomUUID()}`,
      usage: ZERO_USAGE(),
      stopReason: "stop",
      timestamp: Date.now(),
    };
    out.push({ type: "start", partial: output });
    type Block = { index: number; kind: "text" | "thinking" | "tool"; json?: string };
    let blocks = new Map<number, Block>();
    let messageStop: string | undefined;
    let messageTools = 0;
    const usage = output.usage;
    const addUsage = (raw: Record<string, any> | undefined) => {
      if (!raw) return;
      const number = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
      const input = number(raw.input_tokens);
      const cacheRead = number(raw.cache_read_input_tokens);
      const cacheWrite = number(raw.cache_creation_input_tokens);
      const outputTokens = number(raw.output_tokens);
      if (input !== undefined) usage.input = input;
      if (cacheRead !== undefined) usage.cacheRead = cacheRead;
      if (cacheWrite !== undefined) usage.cacheWrite = cacheWrite;
      if (outputTokens !== undefined) usage.output = outputTokens;
      usage.totalTokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
    };
    const roundUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    let contextTokens: number | undefined;
    let reportedWindow: number | undefined;
    const noteContext = (raw: Record<string, any> | undefined) => {
      const used = raw?.used;
      const size = raw?.size;
      if (typeof used === "number" && used > 0) contextTokens = used;
      if (typeof size === "number" && size > 0) reportedWindow = size;
    };
    const markContext = () => {
      if (contextTokens === undefined) return;
      const window = reportedWindow ?? compactionWindowOf(turn.session.binding.session, modelInfo.id);
      output.diagnostics = [
        ...(output.diagnostics ?? []).filter((diagnostic) => diagnostic.type !== CONTEXT_SIZE_DIAGNOSTIC),
        {
          type: CONTEXT_SIZE_DIAGNOSTIC,
          timestamp: Date.now(),
          details: { tokens: contextTokens, window, ...(turn.stale ? { stale: true } : {}) },
        },
      ];
    };
    const closeMessageUsage = () => {
      const sent = usage.input + usage.cacheRead + usage.cacheWrite;
      if (sent > 0 && reportedWindow === undefined) contextTokens = sent + usage.output;
      roundUsage.input += usage.input;
      roundUsage.output += usage.output;
      roundUsage.cacheRead += usage.cacheRead;
      roundUsage.cacheWrite += usage.cacheWrite;
    };
    const finalUsage = () => {
      Object.assign(usage, roundUsage, { totalTokens: roundUsage.input + roundUsage.output + roundUsage.cacheRead + roundUsage.cacheWrite });
    };
    const fail = (reason: "aborted" | "error", message: string) => {
      finalUsage();
      markContext();
      output.stopReason = reason;
      output.errorMessage = message;
      if (reason === "error" && isSafeguardBlockText(message)) output.rawStopReason = "refusal";
      out.push({ type: "error", reason, error: output });
      out.end(output);
    };
    const stop = (reason: "stop" | "length" | "toolUse") => {
      finalUsage();
      markContext();
      output.stopReason = reason;
      out.push({ type: "done", reason, message: output });
      out.end(output);
    };
    const onAbort = () => {
      abortTurn(turn, "Stopped.");
      const wake = turn.wake;
      turn.wake = undefined;
      wake?.();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      for (;;) {
        if (signal?.aborted) {
          abortTurn(turn, "Stopped.");
          fail("aborted", "Stopped.");
          return;
        }
        const item = turn.queue.shift();
        if (!item) {
          await new Promise<void>((resolve) => {
            turn.wake = resolve;
          });
          continue;
        }
        if (item.kind === "end") {
          const outcome = turn.outcome;
          const lostRequest = turn.session.request;
          if (
            outcome &&
            !outcome.ok &&
            sessionLost(outcome.error) &&
            !turn.relaunched &&
            lostRequest &&
            !signal?.aborted &&
            !turn.abort.signal.aborted &&
            output.content.length === 0
          ) {
            const record = (turn.session.record ??= { seen: [] });
            turn.session.cliSessionId = undefined;
            delete record.cliSessionId;
            delete record.context;
            delete record.boundary;
            record.seen = [];
            await saveRecord(turn.session);
            try {
              turn = await startTurn(turn.session, lostRequest, true, signal);
            } catch (error) {
              fail("error", markedError(error, flavor));
              return;
            }
            continue;
          }
          if (!outcome || !outcome.ok) {
            if (signal?.aborted || turn.abort.signal.aborted) fail("aborted", "Stopped.");
            else fail("error", markedError(outcome?.error, flavor));
            return;
          }
          const request = turn.session.request;
          const owed = turn.unsent.filter((message) => !isContextHandoffNudge(textOf(message.content)));
          if (owed.length > 0 && request) {
            const steer = userPrompt(owed);
            try {
              turn = await startTurn(turn.session, { ...request, prompt: steer, steered: owed }, false, signal);
            } catch (error) {
              fail("error", markedError(error, flavor));
              return;
            }
            continue;
          }
          if (!output.content.some((part) => part.type === "text" && part.text.trim()) && outcome.text.trim()) {
            output.content.push({ type: "text", text: outcome.text });
            const index = output.content.length - 1;
            out.push({ type: "text_start", contentIndex: index, partial: output });
            out.push({ type: "text_delta", contentIndex: index, delta: outcome.text, partial: output });
            out.push({ type: "text_end", contentIndex: index, content: outcome.text, partial: output });
          }
          if (flavor === ANTIGRAVITY_CLI_FLAVOR && messageStop === "refusal") {
            output.rawStopReason = "refusal";
            fail("error", "[antigravity/refusal] Gemini refused to complete this request. Try rephrasing it.");
            return;
          }
          stop(flavor === ANTIGRAVITY_CLI_FLAVOR && messageStop === "max_tokens" ? "length" : "stop");
          return;
        }
        const event = item.event;
        // Claude Code can report the allowance after message_stop but before the final result.
        if (event.type === "rate_limit_event" && event.planUsage && usage.totalTokens > 0) output.planUsage = event.planUsage;
        if (event.type !== "stream_event") continue;
        const source = asRecord(event.event);
        if (!source) continue;
        switch (source.type) {
          case "message_start": {
            blocks = new Map();
            messageStop = undefined;
            messageTools = 0;
            Object.assign(usage, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
            const started = asRecord(source.message);
            addUsage(asRecord(started?.usage));
            if (typeof started?.model === "string" && started.model) output.responseModel = started.model;
            break;
          }
          case "content_block_start": {
            const block = asRecord(source.content_block);
            const cliIndex = typeof source.index === "number" ? source.index : -1;
            if (!block) break;
            if (block.type === "text") {
              output.content.push({ type: "text", text: "" });
              const index = output.content.length - 1;
              blocks.set(cliIndex, { index, kind: "text" });
              out.push({ type: "text_start", contentIndex: index, partial: output });
            } else if (block.type === "thinking" || block.type === "redacted_thinking") {
              const thinking: ThinkingContent =
                block.type === "redacted_thinking"
                  ? { type: "thinking", thinking: "", redacted: true, ...(typeof block.data === "string" ? { thinkingSignature: block.data } : {}) }
                  : { type: "thinking", thinking: "" };
              output.content.push(thinking);
              const index = output.content.length - 1;
              blocks.set(cliIndex, { index, kind: "thinking" });
              out.push({ type: "thinking_start", contentIndex: index, partial: output });
            } else if (block.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string") {
              const stellaName = stellaToolNameOf(block.name, [
                ...turn.toolSet.tools.map((tool) => tool.name),
                ...(turn.nextToolSet?.tools.map((tool) => tool.name) ?? []),
              ]);
              const native = stellaName === undefined && !block.name.startsWith("mcp__");
              const name = stellaName ?? block.name;
              const call: ToolCall = { type: "toolCall", id: block.id, name, arguments: {} };
              output.content.push(call);
              const index = output.content.length - 1;
              blocks.set(cliIndex, { index, kind: "tool", json: "" });
              const record: CallRecord = { turn, name, native };
              calls.set(block.id, record);
              turn.callIds.add(block.id);
              messageTools += 1;
              out.push({ type: "toolcall_start", contentIndex: index, partial: output });
            }
            break;
          }
          case "content_block_delta": {
            const block = blocks.get(typeof source.index === "number" ? source.index : -1);
            const delta = asRecord(source.delta);
            if (!block || !delta) break;
            const part = output.content[block.index]!;
            if (block.kind === "text" && part.type === "text" && typeof delta.text === "string") {
              part.text += delta.text;
              out.push({ type: "text_delta", contentIndex: block.index, delta: delta.text, partial: output });
            } else if (block.kind === "thinking" && part.type === "thinking") {
              if (typeof delta.thinking === "string") {
                part.thinking += delta.thinking;
                out.push({ type: "thinking_delta", contentIndex: block.index, delta: delta.thinking, partial: output });
              } else if (typeof delta.signature === "string") {
                part.thinkingSignature = (part.thinkingSignature ?? "") + delta.signature;
              }
            } else if (block.kind === "tool" && part.type === "toolCall" && typeof delta.partial_json === "string") {
              block.json = (block.json ?? "") + delta.partial_json;
              part.arguments = parseStreamingJson(block.json);
              out.push({ type: "toolcall_delta", contentIndex: block.index, delta: delta.partial_json, partial: output });
            }
            break;
          }
          case "content_block_stop": {
            const block = blocks.get(typeof source.index === "number" ? source.index : -1);
            if (!block) break;
            const part = output.content[block.index]!;
            if (part.type === "text") out.push({ type: "text_end", contentIndex: block.index, content: part.text, partial: output });
            else if (part.type === "thinking") out.push({ type: "thinking_end", contentIndex: block.index, content: part.thinking, partial: output });
            else if (part.type === "toolCall") {
              part.arguments = parseStreamingJson(block.json ?? "");
              out.push({ type: "toolcall_end", contentIndex: block.index, toolCall: part, partial: output });
            }
            break;
          }
          case "message_delta": {
            const delta = asRecord(source.delta);
            if (typeof delta?.stop_reason === "string") messageStop = delta.stop_reason;
            addUsage(asRecord(source.usage));
            const planUsage = event.planUsage ?? source.planUsage;
            if (planUsage) output.planUsage = planUsage;
            noteContext(asRecord(source.context));
            break;
          }
          case "message_stop": {
            closeMessageUsage();
            if (messageTools === 0) break;
            if (messageStop === "refusal" || messageStop === "max_tokens") {
              const last = output.content.at(-1);
              const record = last?.type === "toolCall" ? calls.get(last.id) : undefined;
              if (record && last?.type === "toolCall") {
                record.truncated = `Refusing ${last.name}: your stream ended with stop_reason "${messageStop}" while these arguments were still being written, so they are cut off mid-value and were NOT executed. Reissue the call with complete arguments.`;
              }
            }
            stop("toolUse");
            return;
          }
        }
      }
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  };

  const runsOf = (request: Pick<TurnRequest, "model" | "fastMode" | "thinkingLevel">): ClaudeCodeRuns => ({
    model: request.model.id,
    fastMode: request.fastMode,
    thinkingLevel: request.thinkingLevel,
  });

  /** Something of the CLI's own still runs beside the calls that just ended, and would end with its process. */
  const busyBeside = (session: Session, turn: Turn): boolean =>
    (session.background?.length ?? 0) > 0 || [...calls.values()].some((record) => record.turn === turn && record.native && !record.settled);

  const takesHandoff = (session: Session, turn: Turn, conversation: readonly Message[]): boolean => {
    if (turn.done || (session.background?.length ?? 0) > 0) return false;
    if (turn.queue.some((item) => item.kind === "end" || startsTool(item.event))) return false;
    for (const record of calls.values()) if (record.turn === turn && record.native && !record.settled) return false;
    if (options.transport.hydrate === undefined) return false;
    const record = session.record;
    const at = conversation.findLastIndex(isContextBoundary);
    const message = at >= 0 ? conversation[at]! : undefined;
    if (!record || !message || message.role !== "user" || !isContextHandoffText(textOf(message.content))) return false;
    const key = messageKey(message);
    return key !== undefined && key !== record.boundary && !record.seen.includes(key);
  };

  const failStream = (out: AssistantMessageEventStream, modelInfo: Model<Api>, message: string) => {
    const output: AssistantMessage = {
      role: "assistant",
      content: [],
      api: modelInfo.api,
      provider: modelInfo.provider,
      model: modelInfo.id,
      usage: ZERO_USAGE(),
      stopReason: "error",
      errorMessage: message,
      timestamp: Date.now(),
    };
    out.push({ type: "error", reason: "error", error: output });
    out.end(output);
  };

  const streamRound = async (
    registered: Model<Api>,
    context: TranscriptContext,
    streamOptions: SimpleStreamOptions | undefined,
    out: AssistantMessageEventStream,
  ): Promise<void> => {
    const { reference, fastMode } = speedOf(registered.id);
    const modelInfo = fastMode ? { ...registered, id: reference } : registered;
    const fail = (message: string) => failStream(out, modelInfo, message);
    const piSessionId = streamOptions?.sessionId;
    const session = piSessionId ? sessions.get(piSessionId) : undefined;
    if (!session) {
      fail(markedError(new Error(`${flavor.label} can't run this conversation here: it was not opened on the ${flavor.label} engine.`), flavor));
      return;
    }
    const messages = context.messages;
    const systemPrompt = getCurrentSystemPrompt(messages);
    const toolSet = toolSetFor(session.binding, getCurrentTools(messages));
    const conversation = messages.filter((message) => message.role !== "system");
    const asked = conversation.at(-1);
    if (asked?.role === "user" && isContextHandoffNotesRequest(textOf(asked.content))) {
      const thinkingLevel = thinkingLevelOf(streamOptions);
      try {
        const text = await handoffNotes(session, modelInfo, { systemPrompt, ...toolSet, thinkingLevel, fastMode }, conversation, streamOptions?.signal);
        const output: AssistantMessage = {
          role: "assistant",
          content: [{ type: "text", text }],
          api: modelInfo.api,
          provider: modelInfo.provider,
          model: modelInfo.id,
          usage: ZERO_USAGE(),
          stopReason: "stop",
          timestamp: Date.now(),
        };
        out.push({ type: "start", partial: output });
        out.push({ type: "done", reason: "stop", message: output });
        out.end(output);
      } catch (error) {
        fail(markedError(error, flavor));
      }
      return;
    }
    let turn = session.turn;
    let superseded: Turn | undefined;
    if (turn) {
      const lastAssistant = conversation.findLastIndex((message) => message.role === "assistant");
      const tail = conversation.slice(lastAssistant + 1);
      const results = tail.filter((message) => message.role === "toolResult");
      const current = turn;
      const ours = results.length > 0 && results.every((message) => message.role === "toolResult" && current.callIds.has(message.toolCallId));
      const stopped = turn.abort.signal.aborted;
      const replaced = !ours || stopped || (turn.done && turn.queue.length === 0) || takesHandoff(session, turn, conversation);
      if (!replaced) {
        const boundaryAt = conversation.findLastIndex(isContextBoundary);
        const newest = boundaryAt >= 0 ? messageKey(conversation[boundaryAt]!) : undefined;
        if (newest !== undefined && newest !== turn.holds) turn.stale = true;
      }
      const runs = runsOf({ model: modelInfo, fastMode, thinkingLevel: thinkingLevelOf(streamOptions) });
      const toolsMoved = !replaced && !turn.done && toolSetKey(turn.toolSet) !== toolSetKey(toolSet);
      const runsMoved =
        !replaced && !turn.done && options.transport.runsAfterStep === true && !sameRuns(turn.runs, runs) && (toolsMoved || !busyBeside(session, turn));
      const moved = toolsMoved || runsMoved;
      if (moved) {
        turn.nextToolSet = { ...toolSet, runs: runsMoved ? runs : turn.runs };
        turn.carried = results;
      }
      const restarted = moved && turn.endStep?.() === true;
      if (!restarted) turn.carried = undefined;
      if (!toolsMoved && !restarted) turn.nextToolSet = undefined;
      const stranded = toolsMoved && !restarted && dropsBuiltins(turn.toolSet, toolSet);
      if (replaced || stranded) {
        holdUndelivered(session, turn.unsent);
        turn.unsent = [];
        abortTurn(turn, "Superseded.", ours ? "between-steps" : undefined);
        superseded = turn;
        turn = undefined;
      } else {
        const { users } = trailingUsers(tail);
        const unseen = users.filter((message) => {
          const key = messageKey(message);
          return key !== undefined && !session.record?.seen.includes(key);
        });
        const told = unseen.filter((message) => session.wakes?.delete(textOf(message.content).trim()) === true);
        if (told.length > 0) noteSeen(session, told);
        const fresh = unseen.filter((message) => !told.includes(message));
        const held = new Set(turn.unsent.map(messageKey));
        const waiting = [...turn.unsent, ...fresh.filter((message) => !held.has(messageKey(message)))];
        if (waiting.length > 0) {
          const typed = userPrompt(waiting);
          const prompt = { ...typed, text: commandSafe(typed.text, waiting) };
          const steered = turn;
          const injected =
            !restarted &&
            !turn.done &&
            prompt.text &&
            turn.inject?.({
              text: prompt.text,
              images: prompt.images,
              onConsumed: () => {
                noteSeen(session, waiting);
                void saveRecord(session);
              },
              onDropped: () => {
                if (steered.done || steered.abort.signal.aborted) {
                  holdUndelivered(session, waiting);
                  return;
                }
                const queued = new Set(steered.unsent.map(messageKey));
                steered.unsent = [...waiting.filter((message) => !queued.has(messageKey(message))), ...steered.unsent];
              },
            });
          if (injected) {
            turn.unsent = [];
          } else {
            turn.unsent = waiting;
          }
        }
        noteSeen(session, results);
        if (!turn.done) {
          for (const message of results) {
            if (message.role !== "toolResult") continue;
            const record = calls.get(message.toolCallId);
            if (!record || record.native) continue;
            calls.delete(message.toolCallId);
            if (restarted) continue;
            deliver(turn, message.toolCallId, {
              content: typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content,
              ...(message.isError ? { isError: true } : {}),
            });
          }
        }
      }
    }
    const request: TurnRequest = {
      model: modelInfo,
      fastMode,
      messages,
      systemPrompt,
      tools: toolSet.tools,
      nativeTools: toolSet.nativeTools,
      thinkingLevel: thinkingLevelOf(streamOptions),
    };
    session.request = request;
    if (!turn) {
      if (superseded && !superseded.done) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          superseded.settled,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, SUPERSEDED_SETTLE_MS);
          }),
        ]);
        clearTimeout(timer);
      }
      try {
        turn = await startTurn(session, request, false, streamOptions?.signal);
      } catch (error) {
        fail(markedError(error, flavor));
        return;
      }
    }
    await consumeRound(turn, out, modelInfo, streamOptions?.signal);
    const stored = out as unknown as { result(): Promise<AssistantMessage> };
    const message = await stored.result().catch(() => undefined);
    if (message && message.stopReason !== "error" && message.stopReason !== "aborted") {
      noteSeen(session, [message]);
      void saveRecord(session);
    }
  };

  const stream = (modelInfo: Model<Api>, context: TranscriptContext, streamOptions?: StreamOptions | SimpleStreamOptions) => {
    const out = createAssistantMessageEventStream();
    void streamRound(modelInfo, context, streamOptions as SimpleStreamOptions | undefined, out).catch((error: unknown) => {
      // An exception outside the transport (for example while building the request) must also settle pi's stream.
      failStream(out, modelInfo, markedError(error, flavor));
      report(error);
    });
    return out;
  };

  const buildProvider = (): Provider =>
    createProvider({
      id: flavor.providerId,
      name: flavor.label,
      auth: {
        apiKey: {
          name: `${flavor.label} login`,
          resolve: async () => ({ auth: { apiKey: flavor.providerId }, source: `${flavor.label} on this computer` }),
        },
      },
      models: [...modelIds].map(model),
      api: { stream, streamSimple: stream },
    });

  const nativeResult = (toolUseId: string, context: Context): Promise<NativeResult> => {
    noteNativeToolCall(toolUseId);
    const known = nativeResults.get(toolUseId);
    if (known) {
      nativeResults.delete(toolUseId);
      return Promise.resolve(known);
    }
    return new Promise<NativeResult>((resolve) => {
      const waiters = nativeWaiters.get(toolUseId) ?? new Set();
      const settle = (result: NativeResult) => {
        context.abortSignal?.removeEventListener("abort", onAbort);
        resolve(result);
      };
      const onAbort = () => {
        waiters.delete(settle);
        const record = calls.get(toolUseId);
        abortTurn(record?.turn, "Stopped.");
        resolve({ text: "Stopped.", isError: true });
      };
      waiters.add(settle);
      nativeWaiters.set(toolUseId, waiters);
      if (context.abortSignal?.aborted) onAbort();
      else context.abortSignal?.addEventListener("abort", onAbort, { once: true });
    });
  };

  const INTERRUPTED: ToolExecutionResult = {
    output: [{ type: "text", text: "This call was interrupted: Stella restarted before Claude Code finished it." }],
    isError: true,
  };

  const isNativeCall = (callId: string): boolean => calls.get(callId)?.native === true || nativeResults.has(callId);

  const nativeOutcome = async (api: ToolExecutionApi, context: Context): Promise<ToolExecutionResult> => {
    const result = await nativeResult(api.callId, context);
    calls.delete(api.callId);
    return { output: [{ type: "text", text: result.text || "(no output)" }], ...(result.isError ? { isError: true } : {}) };
  };

  const asInnerArguments = (inner: ToolRegistration, args: unknown): unknown => {
    const value = asRecord(args);
    const properties = asRecord(asRecord(inner.parameters)?.properties) ?? {};
    if (value && typeof value.command === "string" && !("cmd" in value) && "cmd" in properties) {
      return {
        cmd: value.command,
        ...(typeof value.timeout === "number" ? { timeout_ms: value.timeout } : {}),
        ...(value.run_in_background === true ? { run_in_background: true } : {}),
      };
    }
    if (!value || typeof value.file_path !== "string" || "path" in value || !("path" in properties)) return args;
    const { file_path, old_string, new_string, replace_all: _replaceAll, ...rest } = value;
    return {
      ...rest,
      path: file_path,
      ...("edits" in properties && typeof old_string === "string"
        ? { edits: [{ oldText: old_string, newText: typeof new_string === "string" ? new_string : "" }] }
        : {}),
    };
  };

  const wrapBuiltin = (name: (typeof WRAPPED_TOOLS)[number]) =>
    wrapTool({ name } as ToolRegistration, (inner) => ({
      ...inner,
      prepareArguments: (args: unknown) => {
        const shaped = asInnerArguments(inner, args);
        return (inner.prepareArguments ? inner.prepareArguments(shaped) : shaped) as never;
      },
      async execute(args, api, context) {
        if (isNativeCall(api.callId)) return await nativeOutcome(api, context);
        if (calls.has(api.callId)) return await inner.execute(args, api, context);
        return INTERRUPTED;
      },
    }));

  const engineOnly = (name: string) =>
    defineTool({
      name,
      description: `${flavor.label}'s ${name}.`,
      parameters: obj({}, { open: true }),
      async execute(_args, api, context) {
        if (isNativeCall(api.callId)) return await nativeOutcome(api, context);
        return INTERRUPTED;
      },
    });

  return {
    provider: buildProvider,
    onProviderChange(listener: (provider: Provider) => void) {
      providerListener = listener;
    },
    ensureModel(id: string): ModelRef {
      const modelId = id.trim() || "default";
      if (!modelIds.has(modelId)) {
        modelIds.add(modelId);
        providerListener?.(buildProvider());
      }
      return { provider: flavor.providerId, modelId };
    },
    contextWindow: windowOf,
    handoverWindow: (id: string, role: ClaudeCodeRole): number => (options.transport.hydrate ? roleWindowOf(role, id) : 0),
    extension(conversationId: string): Extension {
      return defineExtension({
        name: flavor.extensionName,
        tools: flavor.engineOnlyTools.map((name) => engineOnly(name)),
        wraps: flavor.wrappedTools.map(wrapBuiltin),
        hooks: [
          hook(GenerationTask, {
            beforeRequest: async (_request, api, context) => {
              const bound = await bindingOf(conversationId, api, context);
              if (!bound) return undefined;
              const known = sessions.get(bound.piSessionId);
              if (known) known.binding = bound.binding;
              else sessions.set(bound.piSessionId, { piSessionId: bound.piSessionId, binding: bound.binding });
              return undefined;
            },
          }),
          hook(CompactionTask, {
            beforeCompact: async (compaction, api, context) => {
              if (compaction.reason !== "manual") return { kind: "decline" };
              const bound = await bindingOf(conversationId, api, context);
              if (!bound) return { kind: "decline" };
              const summary = await compactWithCli(
                bound.binding,
                bound.model,
                compaction.messages,
                compaction.instructions,
                context.abortSignal,
              ).catch((error: unknown) => {
                report(error);
                return undefined;
              });
              return summary ? { kind: "summary", summary } : { kind: "decline" };
            },
          }),
          hook(ToolTask, {
            beforeTool: async (call, _api, context) => {
              const record = calls.get(call.id);
              if (!record) return undefined;
              if (record.truncated) return { block: record.truncated };
              if (record.native) {
                if (flavor.builtinTools.includes(record.name)) return undefined;
                const result = await nativeResult(call.id, context);
                calls.delete(call.id);
                return { block: `${flavor.label} did not run ${record.name} as a Stella tool; it answered: ${result.text || "(no output)"}` };
              }
              const refused = await cliRuns(record.turn, call.id, record.name, context);
              if (refused !== undefined) return { block: refused };
              return undefined;
            },
            afterTool: (call, result) => {
              const record = calls.get(call.id);
              if (!record || record.native || record.truncated || record.turn.done) return undefined;
              if (result.diagnostics?.some((diagnostic) => diagnostic.code === "aborted")) {
                calls.delete(call.id);
                abortTurn(record.turn, "Stopped.");
                return undefined;
              }
              if (result.control || !builtinWaits(record.turn, call.id)) return undefined;
              calls.delete(call.id);
              const content = (result.output ?? []).filter((part): part is TextContent | ImageContent => part.type === "text" || part.type === "image");
              const diagnostics = result.diagnostics ?? [];
              if (diagnostics.length > 0) {
                content.push({
                  type: "text",
                  text: `<harness>\n${diagnostics.map((diagnostic) => `[${diagnostic.severity}] ${diagnostic.message}`).join("\n")}\n</harness>`,
                });
              }
              if (content.length === 0) content.push({ type: "text", text: "(no output)" });
              deliver(record.turn, call.id, { content, ...(result.isError ? { isError: true } : {}) });
              return undefined;
            },
          }),
        ],
      });
    },
    onBackgroundWake(listener: (session: ClaudeCodeSessionRef, wake: { key: string; text: string }) => void): () => void {
      wakeListeners.add(listener);
      return () => wakeListeners.delete(listener);
    },
    onCompaction(
      listener: (session: ClaudeCodeSessionRef, compaction: ClaudeCodeCompaction, conversation: ConversationId) => void,
    ): () => void {
      compactionListeners.add(listener);
      return () => compactionListeners.delete(listener);
    },
    onStatus(listener: (session: ClaudeCodeSessionRef, status: ClaudeCodeStatus) => void): () => void {
      statusListeners.add(listener);
      return () => statusListeners.delete(listener);
    },
    abort(conversationId: string, scope: { agents?: boolean; threadId?: string } = {}) {
      for (const session of sessions.values()) {
        const ref = session.binding.session;
        if (ref.conversationId !== conversationId) continue;
        if (scope.threadId !== undefined ? ref.threadId !== scope.threadId : ref.threadId !== undefined && !scope.agents) continue;
        abortTurn(session.turn, "Stopped.");
      }
    },
    rootTurns(conversationId: string): () => void {
      const turns: Turn[] = [];
      for (const session of sessions.values()) {
        const ref = session.binding.session;
        if (ref.conversationId === conversationId && ref.threadId === undefined && session.turn && !session.turn.done) turns.push(session.turn);
      }
      return () => {
        for (const turn of turns) abortTurn(turn, "Stopped.");
      };
    },
    stop(conversationId: string, threadId: string) {
      for (const [id, session] of sessions) {
        const ref = session.binding.session;
        if (ref.conversationId !== conversationId || ref.threadId !== threadId) continue;
        abortTurn(session.turn, "Stopped.");
        options.transport.close?.(ref);
        sessions.delete(id);
      }
    },
    wakeUsageLimitHolds(conversationId: string, choice?: UsageLimitChoice): number {
      const keys = new Set<string>();
      for (const session of sessions.values()) {
        const ref = session.binding.session;
        if (ref.conversationId === conversationId) keys.add(ref.sessionKey);
      }
      return keys.size > 0 ? (options.transport.wakeUsageLimitHolds?.(keys, choice) ?? 0) : 0;
    },
    compacting: (piSessionId: string): boolean => sessions.get(piSessionId)?.hold === "compacting",
    holding: (piSessionId: string): boolean => sessions.get(piSessionId)?.hold === "user",
    lastSignAt: (piSessionId: string): number | undefined => sessions.get(piSessionId)?.lastSignAt,
    running(conversationId: string): boolean {
      for (const session of sessions.values()) {
        if (session.binding.session.conversationId === conversationId && session.turn && !session.turn.done) return true;
      }
      return false;
    },
    release(conversationId: string, threadId: string) {
      for (const session of sessions.values()) {
        const ref = session.binding.session;
        if (ref.conversationId !== conversationId || ref.threadId !== threadId) continue;
        if (session.turn && !session.turn.done) continue;
        (options.transport.release ?? options.transport.close)?.call(options.transport, ref);
      }
    },
    /** Starts a conversation's own session over: the next turn gives a new one what the conversation holds now. */
    async forget(piSessionId: string): Promise<void> {
      const session = sessions.get(piSessionId);
      const held = session?.record ?? (await options.sessions.read(piSessionId).catch(() => undefined));
      if (!held && !session) return;
      if (session) {
        session.record = { seen: [] };
        delete session.cliSessionId;
        options.transport.close?.(session.binding.session);
      }
      await options.sessions.write(piSessionId, { seen: [] });
    },
    close(conversationId: string) {
      for (const [id, session] of sessions) {
        if (session.binding.session.conversationId !== conversationId) continue;
        session.closing = true;
        abortTurn(session.turn, "Closed.");
        options.transport.close?.(session.binding.session);
        sessions.delete(id);
      }
    },
  };
}
