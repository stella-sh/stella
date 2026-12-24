import { createClaudePlanMeter } from "./claude-plan-usage.js";
import { serverNow, steadyNow } from "@stella/contracts/server-clock";
import { forkTimeoutFiber } from "../cli/effect-runtime.js";
import { spawnSync } from "child_process";
import { claudeCodeQuitting, claudeCodeResumed, markClaudeCodeQuitting } from "./claude-code-quitting.js";
import { signalOwnChild } from "@stella/node-shared/shared/process-identity.js";
import { ensurePrivateDirSync } from "@stella/node-shared/shared/private-fs.js";
import {
  claudeUsageLimitOf,
  CLAUDE_MODEL_LIMIT_CONTINUE,
  claudeModelFamilyOf,
  claudeModelLimitFamilyOf,
  claudeModelLimitStandInText,
  claudeRejectedRateLimitOf,
  ClaudeModelLimits,
  type ClaudeModelFamily,
  formatClaudeUsageLimitReset,
  USAGE_LIMIT_BACKGROUND_NOTE,
  type ClaudeUsageLimit,
  claudeModelLimitOffer,
  type UsageLimitChoice,
  type UsageLimitOffer,
} from "@stella/contracts/claude-usage-limit";
import type { ChildProcess, ChildProcessByStdio } from "child_process";
import type { Readable, Writable } from "stream";
import { StringDecoder } from "node:string_decoder";
import { commandIdleWakeLines, createCommandIdleWatch, type CommandIdleWatch } from "../shared/command-idle-watch.js";
import { findProcessWritingTo } from "../shared/process-liveness.js";
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { executeToolWithInactivityBound } from "./tool-inactivity.js";
import { CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT_MS } from "./claude-code-mcp-timeouts.js";
import { claudeCodeImageBlock } from "./claude-code-transcript.js";
import {
  forkCancelableTimeout,
  integrationsRuntime,
} from "./effect-runtime.js";
import { watchChildStdio } from "../shared/child-stdio.js";
import { trackAgentProcess } from "../shared/agent-process-registry.js";
import { prepareTaskContainment, spawnContained } from "../shared/task-containment.js";
import { hasChildProcesses, recordTaskProcess } from "../shared/task-processes.js";
import { sanitizeSensitiveData } from "@stella/contracts/sensitive-data";
import {
  isSafeguardBlockText,
  markSafeguardBlock,
} from "@stella/contracts/safeguard-block";
import {
  CLAUDE_CODE_MODEL_ALIASES,
  formatClaudeCodeResolvedModel,
  readClaudeCodeResolvedModels,
  readClaudeCodeContextWindows,
  recordClaudeCodeContextWindows,
  recordClaudeCodeResolvedModel,
} from "./claude-code-resolved-models.js";
import { buildExternalCliChildEnv } from "@stella/node-shared/integrations/external-cli-resolution.js";
import { CLAUDE_CODE_GUARDED_SHELL_TOOLS, redactClaudeCodeToolOutput } from "./claude-code-output-redaction.js";
import {
  CLAUDE_CLI_UNUSABLE_CODE,
  noteClaudeCliLaunchFailed,
  selectClaudeCli,
  type ClaudeCliLaunch,
} from "./claude-cli-launch.js";
import {
  createClaudeCodeToolMcpHost,
  type ClaudeCodeToolControlChannel,
  type ClaudeCodeToolMcpActiveTurn,
  type ClaudeCodeToolMcpHost,
} from "./claude-code-tool-mcp-host.js";
import {
  CLAUDE_CODE_PLAIN_TOOL_NAMES_ENV,
  stellaToolNameFromClaudeCode,
} from "@stella/contracts/claude-code-tool-names";
import { getClaudeCodeConfig, type ClaudeCodeConfigAccess } from "../storage/local-llm-credential-access.js";
import {
  CLAUDE_FABLE_CREDITS_NOTICE,
  CLAUDE_FABLE_CREDITS_STAND_IN,
  claudeFableUsesCredits,
  isClaudeBestModel,
} from "@stella/contracts/claude-plan";
import type { StepCutCause } from "@stella/contracts/step-cuts";
import { isStandInActive, STAND_IN_LOG_PREFIX } from "@stella/contracts/stand-in";
import { prepareClaudeHostLogin, CLAUDE_HOST_LOGIN_FD, type ClaudeHostLogin } from "./claude-code-host-login.js";
import { takeOverSignedOutClaudeSessions } from "./claude-signed-out-sessions.js";
import { claudeCliCommand } from "./stand-in/claude-cli-launch.js";
import { findNativeCCompiler } from "./native-c-compiler.js";
import {
  claudeCliHasOption,
  claudeCliTakesSystemPromptFile,
  claudeCliResumesAtMessage,
  claudeSessionProjectDir,
  correctClaudeStepCutsInFile,
  resolveClaudeWorkingFolder,
  stripClaudeThinkingFromSessionFile,
} from "./claude-code-session-files.js";
import type {
  ToolMetadata,
  ToolResult,
  ToolUpdateCallback,
} from "../tools/types.js";
import { bunExecutable } from "../shared/bun-executable.js";

export type ClaudeStreamEvent = Record<string, any>;
type ClaudeToolArgs = Record<string, any>;
type McpCallRecord = {
  toolCallId: string;
  toolName: string;
  status: "started" | "completed";
  argsSummary: string;
  outcomeSummary?: string;
};
type ClaudeToolUseTruncation = {
  toolCallId: string;
  toolName: string;
  toolArgs: ClaudeToolArgs;
  stopReason: string;
  category?: string;
  explanation?: string;
};
type ClaudeCodeStatusChange =
  | { state: "running" | "compacting" | "model-fallback"; text: string }
  | { state: "usage-limit"; text: string; until?: number; monthly?: true; offer?: UsageLimitOffer }
  | { state: "usage-limit-end"; text: string; resumed: boolean }
  | { state: "login-required"; text: string; email?: string; cause?: "keychain" }
  | { state: "login-required-end"; text: string; resumed: boolean };
type ClaudeCodeImage = { mimeType: string; data: string };
type ClaudeCodeUsage = {
  inputTokens: number | undefined;
  outputTokens: number | undefined;
};
type ClaudeCodeStepResult = {
  message: string;
  sessionId: string;
  usage: ClaudeCodeUsage | undefined;
  delivered?: boolean;
};
export type ClaudeCodeTurnResult = {
  text: string;
  sessionId: string;
  usage: ClaudeCodeUsage | undefined;
  delivered?: true;
};
type ClaudeCodeInjectInput = {
  text: string;
  images?: ClaudeCodeImage[];
  onConsumed?: () => void;
  onDropped?: () => void;
};
export type ClaudeCodeTurnRequest = {
  runId?: string;
  sessionKey: string;
  idleCloseMs?: number;
  persistedSessionId?: string;
  modelId: string;
  stellaAppDir?: string;
  shellEnv?: Record<string, string>;
  cliBridgeSocketPath?: string;
  vanilla?: boolean;
  forkSession?: boolean;
  /** False: the CLI keeps no session transcript on disk (a one-shot that is never resumed). */
  persistSession?: boolean;
  denyTools?: boolean;
  effortLevel?: string;
  fastMode?: boolean;
  prompt: string;
  resumeFallbackPrompt?: string;
  reseed?: () => Promise<{ sessionId: string; prompt: string } | undefined>;
  systemPrompt?: string;
  cwd?: string;
  settingSources?: readonly ("user" | "project" | "local")[];
  attachments?: readonly { url: string; mimeType?: string }[];
  images?: readonly ClaudeCodeImage[];
  tools: readonly ToolMetadata[];
  nativeTools?: readonly string[];
  nativeToolCallIds?: boolean;
  boundToolInactivity?: boolean;
  allowEmptyFinal?: boolean;
  quietFinal?: boolean;
  autoCompactWindowTokens?: number;
  contextGauge?: boolean;
  abortSignal?: AbortSignal;
  holdOnUsageLimit?: boolean;
  offerModelSwitch?: boolean;
  holdOnLoginRequired?: boolean;
  executeTool: (
    toolCallId: string,
    toolName: string,
    toolArgs: Record<string, unknown>,
    signal?: AbortSignal,
    onUpdate?: ToolUpdateCallback,
  ) => Promise<ToolResult>;
  onToolUpdate?: (args: {
    toolCallId: string;
    toolName: string;
    update: ToolResult;
  }) => void;
  onToolResponseWritten?: (args: {
    toolCallId: string;
    toolName: string;
  }) => void | Promise<void>;
  onNativeToolStart?: (args: {
    toolCallId: string;
    toolName: string;
    toolArgs: ClaudeToolArgs;
  }) => void;
  onNativeToolEnd?: (args: {
    toolCallId: string;
    toolName: string;
    result: string;
    isError: boolean;
  }) => void;
  onTurnControl?: (control: {
    inject: (input: ClaudeCodeInjectInput) => boolean;
    endStep: () => boolean;
  }) => (() => void) | undefined;
  onIntermediateResult?: (result: ClaudeCodeStepResult) => void;
  toolSetAfterStep?: () => ClaudeCodeToolSetChange | undefined;
  /** Why the session's last step was cut off, for the log it resumes from. */
  cut?: StepCutCause;
  onBackgroundWake?: (wake: ClaudeCodeBackgroundWake) => void;
  onBackgroundTasks?: (tasks: ClaudeCodeBackgroundTaskInfo[]) => void;
  backgroundWake?: boolean;
  onSessionId?: (sessionId: string) => void;
  onSessionCheckpoint?: (checkpoint: {
    sessionId: string;
    configDir: string | null;
    cwd: string;
    final: boolean;
  }) => void;
  onStatusChange?: (status: ClaudeCodeStatusChange) => void;
  onStream?: (chunk: string) => void;
  onStreamEvent?: (event: ClaudeStreamEvent) => void;
  onModelRound?: (round: { messageId?: string; toolCallCount: number }) => void;
  onProtocolInit?: (init: {
    tools: string[];
    mcpServers: { name?: string; status?: string }[];
  }) => void;
};
export type ClaudeCodeBackgroundWake = {
  id: string;
  tasks: { summary: string; status?: string; outputFile?: string }[];
};
/** A background command or monitor a Claude Code process runs (`background_tasks_changed`, verified against CLI 2.1.327). */
export type ClaudeCodeBackgroundTaskInfo = { id: string; description: string; kind?: string };
export type ClaudeCodeToolSetChange = {
  tools: readonly ToolMetadata[];
  nativeTools: readonly string[];
  systemPrompt?: string;
  prompt: string;
  modelId?: string;
  fastMode?: boolean;
  effortLevel?: string;
};
const MAX_TOOL_SET_CHANGES_PER_TURN = 4;
const STEP_CUT_EXIT_WAIT_MS = 5_000;

export { CLAUDE_CODE_AGENT_AUTO_COMPACT_WINDOW } from "@stella/contracts/context-handoff";
import { contextGaugeLine } from "@stella/contracts/context-handoff";
type ClaudeCodeInjection = {
  consumed: boolean;
  answered?: boolean;
  dropped?: boolean;
  onConsumed?: () => void;
  onDropped?: () => void;
  text: string;
};
type NativeToolCall = {
  toolName: string;
  toolArgs: ClaudeToolArgs;
  settled?: boolean;
};
type PendingStep = {
  request: ClaudeCodeTurnRequest;
  resolve: (result: ClaudeCodeStepResult) => void;
  reject: (error: unknown) => void;
  emitStreamDelta: (event: ClaudeStreamEvent) => void;
  mcpCalls: McpCallRecord[];
  activeNativeToolUseIds: Set<string>;
  nativeToolCalls: Map<string, NativeToolCall>;
  injections: Map<string, ClaudeCodeInjection>;
  hasOutput?: boolean;
  idleTimer?: ReturnType<typeof setTimeout>;
  /** Claude Code is retrying a request it can't get through, and the model hasn't answered since: when that began. */
  unreachable?: { cancel: () => void; last: ClaudeApiRetry };
  abortListener?: () => void;
  detachTurnControl?: () => void;
  intermediateResult?: ClaudeCodeStepResult;
  safeguardBlock?: ClaudeCodeSafeguardBlock;
  answeredMcpCallCount?: number;
  stellaToolsRunning?: number;
  quietInterrupted?: boolean;
  /** The uuid this step's prompt was written with; Claude Code replays it when it takes the prompt. */
  promptUuid?: string;
  promptReplayed?: boolean;
};
type ClaudeCodeChild = ChildProcessByStdio<Writable, Readable, Readable>;
type ClaudeCodeProcessState = {
  child: ClaudeCodeChild;
  stdoutBuffer: string;
  stdoutDecoder: StringDecoder;
  stderrText: string;
  finalSessionId: string;
  pending: PendingStep[];
  closed: boolean;
  compacting: boolean;
  stalledCompactions: number;
  launchConfig: string;
  cliIdentity: string | null;
  claudeConfigDir: string | null;
  executable?: string;
  printed?: boolean;
  lastEntryUuid?: string;
  handleLine?: (line: ClaudeStreamEvent) => "stop" | undefined;
  toolChannel?: ClaudeCodeToolControlChannel;
  hostLogin?: ClaudeHostLogin;
  adrift?: {
    lines: ClaudeStreamEvent[];
    woke: boolean;
    tasks: BackgroundTask[];
    wakeId?: string;
    rewake?: () => void;
    echo?: true;
  };
  finished?: BackgroundTask[];
  echoAt?: number;
  background?: ClaudeCodeBackgroundTaskInfo[];
  backgroundChangedAt?: number;
  /**
   * Commands Claude Code runs in the foreground of a tool call (`task_started` with `is_backgrounded: false`, verified
   * against CLI 2.1.332). It still announces their end with a `task_notification` (no `output_file`), which is the
   * tool call's own result, not a background command reporting.
   */
  foregroundTasks?: Set<string>;
  endReason?: string;
  backgroundTold?: true;
  idle?: { watch: CommandIdleWatch; tasks: Map<string, () => void> };
};
type BackgroundTask = ClaudeCodeBackgroundWake["tasks"][number] & {
  id?: string;
};
export const backgroundTaskListOf = (line: ClaudeStreamEvent): ClaudeCodeBackgroundTaskInfo[] | undefined => {
  if (line.type !== "system" || line.subtype !== "background_tasks_changed") return undefined;
  if (!Array.isArray(line.tasks)) return [];
  const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);
  return (line.tasks as unknown[]).flatMap((raw, index) => {
    const task = asObject(raw);
    if (!task) return [];
    const kind = text(task.task_type);
    return [
      {
        id: text(task.task_id) ?? `task-${index}`,
        description: (text(task.description) ?? "a background command").slice(0, 300),
        ...(kind ? { kind } : {}),
      },
    ];
  });
};
const stoppedBackgroundTask = (task: ClaudeCodeBackgroundTaskInfo, reason: string): BackgroundTask => ({
  summary: `${/monitor/i.test(task.kind ?? "") ? "Monitor" : "Background command"} "${task.description}" was stopped before it finished (${reason}), so it will not report.`,
  status: "stopped",
});
const MONITOR_EVENT_TASK: BackgroundTask = {
  summary: "A monitor you started reported an event.",
  status: "event",
};
const echoesEndedSession = (task: BackgroundTask) =>
  task.status === "stopped" && /didn.t finish before the previous session ended/iu.test(task.summary);
const ECHO_QUERY_WINDOW_MS = 30 * 1000;
const callsStellaTool = (line: ClaudeStreamEvent) => {
  if (line.type !== "assistant") return false;
  const content = asObject(line.message)?.content;
  return (
    Array.isArray(content) &&
    content.some((block) => {
      const entry = asObject(block);
      return entry?.type === "tool_use" && typeof entry.name === "string" && entry.name.startsWith("mcp__");
    })
  );
};
const backgroundTaskOf = (
  line: ClaudeStreamEvent,
): BackgroundTask | undefined => {
  if (line.type !== "system" || line.subtype !== "task_notification") {
    return undefined;
  }
  const text = (value: unknown) =>
    typeof value === "string" && value.trim() ? value.trim() : undefined;
  const id = text(line.uuid);
  const status = text(line.status);
  const outputFile = text(line.output_file);
  return {
    summary:
      text(line.summary) ?? "A command you ran in the background finished.",
    ...(id ? { id } : {}),
    ...(status ? { status } : {}),
    ...(outputFile ? { outputFile } : {}),
  };
};
const noteForegroundTask = (
  processState: ClaudeCodeProcessState,
  line: ClaudeStreamEvent,
  backgroundList: ClaudeCodeBackgroundTaskInfo[] | undefined,
): boolean => {
  if (backgroundList) {
    for (const task of backgroundList) processState.foregroundTasks?.delete(task.id);
    return false;
  }
  if (line.type !== "system" || typeof line.task_id !== "string") return false;
  if (line.subtype === "task_started") {
    if (line.is_backgrounded === false) (processState.foregroundTasks ??= new Set()).add(line.task_id);
    return false;
  }
  if (line.subtype === "task_updated") {
    const patch = asObject(line.patch);
    if (patch?.is_backgrounded === true) processState.foregroundTasks?.delete(line.task_id);
    return false;
  }
  if (line.subtype !== "task_notification" || !processState.foregroundTasks?.has(line.task_id)) return false;
  processState.foregroundTasks.delete(line.task_id);
  return !(typeof line.output_file === "string" && line.output_file.trim());
};
type ClaudeCodeSession = {
  sessionId: string;
  reseededSessionId?: string;
  cwd: string | undefined;
  lastUsedAt: number;
  turnCount: number;
  resumeReady: boolean;
  running: boolean;
  idleCloseMs?: number;
  queue: {
    request: ClaudeCodeTurnRequest;
    resolve: (result: ClaudeCodeTurnResult) => void;
    reject: (error: unknown) => void;
  }[];
  artifactDir?: string;
  process?: ClaudeCodeProcessState;
  mcpHost?: ClaudeCodeToolMcpHost;
  mcpToolCatalogKey?: string;
  settingsPath?: string;
  systemPromptPath?: string;
  settingsText?: string;
  activeMcpTurn?: ClaudeCodeToolMcpActiveTurn;
  activeNativeToolUseCorrelator?: ClaudeNativeToolUseCorrelator;
  modelOverride?: string;
  modelLimitOverride?: boolean;
  modelBeforeLimit?: string;
  rejectedRateLimit?: { type?: string; resetsAt?: number };
  modelLimitNotice?: string;
  unidentifiedModelLimits?: ClaudeModelLimits;
  planOverride?: boolean;
  pinDefault?: boolean;
  fableOverloadFailures?: number;
  allowEmptyNativeFinal?: boolean;
  consumedSteeringTexts?: string[];
  toolSetChanges?: number;
  backgroundTasks?: number;
  gauge?: { tokens: number; window?: number; since: number };
  onBackgroundWake?: (wake: ClaudeCodeBackgroundWake) => void;
  onBackgroundTasks?: (tasks: ClaudeCodeBackgroundTaskInfo[]) => void;
  mcpTurnWaiters?: Set<(turn: ClaudeCodeToolMcpActiveTurn | undefined) => void>;
  modelFallbackNotified?: boolean;
  backgroundShellStarted?: boolean;
  claudeLoginEmail?: string;
  claudeLoginConfigDir?: string | null;
  thinkingStripped?: boolean;
  quietResumeAt?: string;
  resumeAtNextSpawn?: string;
  /** Why the step before the next launch was cut off, as far as Stella knows. */
  cut?: StepCutCause;
  lastChild?: ChildProcess;
};
type ClaudeCodeError = Error & { code?: string; status?: number };
const CLAUDE_CODE_MODEL_PREFIX = "claude-code/";
const CLAUDE_CODE_FALLBACK_MODEL = "opus";
const OVERLOAD_FABLE_ATTEMPTS = 3;
/** CLI error text for an exhausted-overload failure. Wording verified against CLI 2.1.32. */
export const isClaudeCodeOverloadError = (message: string) =>
  /overloaded/i.test(message);
/**
 * Claude Code's own report of a failed API request ("API Error: …"), which it writes as an assistant message of its
 * own (`is_api_error_message`, model `<synthetic>`, an `error` kind; verified against CLI 2.1.332). It is never the
 * model's reply: when the failure ends the turn the result repeats it as the turn's error, and otherwise the CLI has
 * already retried without what failed (`media_removed`: an image or document the API refused).
 */
export const isClaudeCodeApiErrorMessage = (event: { type?: unknown; [key: string]: unknown }): boolean => {
  if (event.type !== "assistant") return false;
  if (event.is_api_error_message === true) return true;
  const message = event.message && typeof event.message === "object" ? (event.message as { model?: unknown }) : undefined;
  return message?.model === "<synthetic>" && typeof event.error === "string" && event.error.length > 0;
};
export type ClaudeCodeSafeguardBlock = { model?: string };
/**
 * What a stream event says about a safety block on the step's last model
 * response: the block, `"answered"` when a later response ended normally
 * (the CLI retries a refusal itself), or null. The CLI reports a block as
 * `system`/`model_refusal_no_fallback` and as a response whose
 * `stop_reason` is `refusal` (verified against CLI 2.1.321).
 */
export const getClaudeCodeSafeguardBlockFromStreamEvent = (
  event: ClaudeStreamEvent,
): ClaudeCodeSafeguardBlock | "answered" | null => {
  const model = (value: unknown) =>
    typeof value === "string" && value.trim()
      ? { model: formatClaudeCodeResolvedModel(value.trim()) }
      : {};
  if (event.type === "system") {
    return event.subtype === "model_refusal_no_fallback"
      ? model(event.original_model)
      : null;
  }
  if (typeof event.parent_tool_use_id === "string") return null;
  const stopped = (stopReason: unknown, modelId: unknown) =>
    typeof stopReason !== "string" || !stopReason
      ? null
      : stopReason === "refusal"
        ? model(modelId)
        : ("answered" as const);
  if (event.type === "assistant") {
    const message = asObject(event.message);
    return stopped(message?.stop_reason, message?.model);
  }
  if (event.type === "stream_event") {
    const inner = asObject(event.event);
    return inner?.type === "message_delta"
      ? stopped(asObject(inner.delta)?.stop_reason, undefined)
      : null;
  }
  return null;
};
/**
 * `default` clears any override and runs the account's recommended model, so
 * no `--model` flag is passed for it.
 */
const CLAUDE_CODE_ALIASES = CLAUDE_CODE_MODEL_ALIASES;
const CLAUDE_CODE_ALIAS_LABELS: Record<
  (typeof CLAUDE_CODE_ALIASES)[number],
  { displayName: string; description: string }
> = {
  default: {
    displayName: "Default",
    description: "Recommended model for your Claude account",
  },
  best: {
    displayName: "Best",
    description: "Most capable model available to you",
  },
  fable: {
    displayName: "Fable",
    description: "Long, hard tasks and deep autonomy",
  },
  opus: {
    displayName: "Opus",
    description: "Latest Opus for complex reasoning",
  },
  sonnet: {
    displayName: "Sonnet",
    description: "Latest Sonnet for everyday work",
  },
  haiku: {
    displayName: "Haiku",
    description: "Fast and efficient for simple tasks",
  },
  opusplan: {
    displayName: "Opus Plan",
    description: "Plans on Opus, executes on Sonnet",
  },
  "sonnet[1m]": {
    displayName: "Sonnet · 1M context",
    description: "Sonnet with a 1M-token context window",
  },
  "opus[1m]": {
    displayName: "Opus · 1M context",
    description: "Opus with a 1M-token context window",
  },
};
const SESSION_IDLE_TTL_MS = 30 * 60 * 1000;
const SIGTERM_TIMEOUT_MS = 1_500;
const SIGKILL_TIMEOUT_MS = 4_000;
const MAX_STDERR_CAPTURE = 4_000;
const DEFAULT_STEP_STARTUP_IDLE_TIMEOUT_MS = 15 * 1000;
const DEFAULT_STEP_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
// Claude Code offers no way to cancel one native tool, so a silent native
// tool is bounded only by restarting the CLI process after this long.
const DEFAULT_STEP_TOOL_IDLE_TIMEOUT_MS = 20 * 60 * 1000;
// Claude Code retries a request it can't get through ten times over about three minutes, printing only `api_retry`
// lines: to a new user that's a send that never answers. Past this the turn ends with an error that says why.
const DEFAULT_UNREACHABLE_TIMEOUT_MS = 90 * 1000;
const DEFAULT_TOOL_CATALOG_TIMEOUT_MS = 40 * 1000;
const MAX_ADRIFT_LINES = 50_000;
const ADRIFT_REWAKE_INTERVAL_MS = 30 * 1000;
const BACKGROUND_SETTLE_MS = 2 * 60 * 1000;
const endAdrift = (processState: ClaudeCodeProcessState) => {
  const held = processState.adrift;
  held?.rewake?.();
  processState.adrift = undefined;
  return held;
};
const releaseMcpTurnWaiters = (session: ClaudeCodeSession) => {
  if (session.process?.adrift && !session.process.closed) return;
  for (const waiter of [...(session.mcpTurnWaiters ?? [])]) {
    waiter(session.activeMcpTurn);
  }
};
const activeMcpTurnFor = (
  session: ClaudeCodeSession,
):
  | ClaudeCodeToolMcpActiveTurn
  | undefined
  | Promise<ClaudeCodeToolMcpActiveTurn | undefined> => {
  if (session.activeMcpTurn || !session.process?.adrift) {
    return session.activeMcpTurn;
  }
  return new Promise((resolve) => {
    const waiters = (session.mcpTurnWaiters ??= new Set());
    const settle = (turn: ClaudeCodeToolMcpActiveTurn | undefined) => {
      waiters.delete(settle);
      resolve(turn);
    };
    waiters.add(settle);
  });
};
const CLAUDE_CODE_COMPACTING_TEXT = "Compacting context";
const CLAUDE_CODE_RUNNING_TEXT = "Working";
const CLAUDE_CLI_REPAIRING_TEXT = "Repairing Claude Code on this computer";
export const MAX_STALLED_COMPACTIONS = 3;
const CLAUDE_CODE_COMPACTION_LOOP_MESSAGE =
  "Claude Code entered a compaction loop.";
const MAX_STEP_RECOVERIES_PER_TURN = 2;
const CLAUDE_CODE_VISIBLE_OUTPUT_NUDGE =
  "[Your previous response had no visible output. Please continue and produce a user-visible response.]";
export const isClaudeCodeVisibleOutputNudge = (event: ClaudeStreamEvent): boolean => {
  if (event.type !== "user" || event.isSynthetic !== true) return false;
  const content = asObject(event.message)?.content;
  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? asObject(content[0])?.text
        : undefined;
  return typeof text === "string" && text.trim() === CLAUDE_CODE_VISIBLE_OUTPUT_NUDGE;
};
export const buildClaudeCodeInterruptRequest = (): string =>
  JSON.stringify({
    type: "control_request",
    request_id: crypto.randomUUID(),
    request: { subtype: "interrupt" },
  });
const summarizeMcpLedgerValue = (value: unknown, maxChars: number) => {
  let serialized;
  try {
    serialized = JSON.stringify(sanitizeSensitiveData(value));
  } catch {
    serialized = "[unserializable]";
  }
  return serialized.length > maxChars
    ? `${serialized.slice(0, maxChars)}...[truncated]`
    : serialized;
};
export class ClaudeCodeProcessEndedError extends Error {
  code = "CLAUDE_CODE_PROCESS_ENDED";

  exitCode: number | null;

  mcpCalls: McpCallRecord[];
  beforeStart?: string;
  constructor(
    message: string,
    exitCode: number | null = null,
    mcpCalls: McpCallRecord[] = [],
    beforeStart?: string,
  ) {
    super(message);
    this.name = "ClaudeCodeProcessEndedError";
    this.exitCode = exitCode;
    this.mcpCalls = mcpCalls;
    if (beforeStart) this.beforeStart = beforeStart;
  }
}
const launchFailureText = (
  executable: string,
  code: number | null | string,
  stderr: string,
): string =>
  `Claude Code (${executable}) exited with code ${code ?? "unknown"} before it started` +
  (stderr.trim() ? `: ${stderr.trim()}` : ", without printing anything.");
export class ClaudeCodeSafeguardBlockError extends Error {
  code = "CLAUDE_CODE_SAFEGUARD_BLOCK";

  model?: string;
  constructor(message: string, block: ClaudeCodeSafeguardBlock) {
    super(markSafeguardBlock("claude-code", message));
    this.name = "ClaudeCodeSafeguardBlockError";
    if (block.model) this.model = block.model;
  }
}
export class ClaudeCodeMalformedResultError extends Error {
  code: string;

  kind: "result_error" | "empty_result";
  promptReplayed?: boolean;

  mcpCalls: McpCallRecord[];
  constructor(
    message: string,
    kind: "result_error" | "empty_result",
    mcpCalls: McpCallRecord[] = [],
  ) {
    super(message);
    this.name = "ClaudeCodeMalformedResultError";
    this.kind = kind;
    this.code = kind === "result_error" ? "CLAUDE_CODE_RESULT_ERROR" : "CLAUDE_CODE_EMPTY_RESULT";
    this.mcpCalls = mcpCalls;
  }
}
export class ClaudeCodeCompactionLoopError extends Error {
  code = "CLAUDE_CODE_COMPACTION_LOOP";

  mcpCalls: McpCallRecord[];
  constructor(mcpCalls: McpCallRecord[] = []) {
    super(CLAUDE_CODE_COMPACTION_LOOP_MESSAGE);
    this.name = "ClaudeCodeCompactionLoopError";
    this.mcpCalls = mcpCalls;
  }
}
export const claudeLoginEndedText = (email: string | undefined) =>
  email
    ? `Your Claude sign-in for ${email} on this computer has ended. Sign in again in the Account menu to continue.`
    : "Your Claude sign-in on this computer has ended. Sign in again in the Account menu to continue.";
const CLAUDE_LOGIN_HOLD_TEXT = "Waiting for you to sign in to Claude again. Your message is kept and goes out once you do.";
export const claudeLoginUnreachableText = (email: string | undefined) =>
  `Claude Code on this Mac can't find your Claude sign-in${email ? ` for ${email}` : ""} in the Keychain, although it is still saved in your login keychain. Usually this means the login keychain was taken off the Mac's Keychain search list. Nothing was signed out, and signing in again isn't needed: it works again once the login keychain is back on the search list.`;
const CLAUDE_LOGIN_KEYCHAIN_HOLD_TEXT =
  "Claude Code can't find your Claude sign-in in this Mac's Keychain, although it is still saved there. Your message is kept and goes out once it is found again.";
export const checkClaudeCodeAuth = async () => {
  const config = await getClaudeCodeConfig();
  if (config.signedIn) return { status: "ok" };
  return {
    status: "reauth_required",
    message: config.unreachable ? claudeLoginUnreachableText(config.email) : claudeLoginEndedText(config.email),
  };
};
/**
 * The CLI's wording for a login that is over (time limit, refresh refused,
 * revoked, signed out), as opposed to a one-off 401.
 */
const isEndedClaudeLogin = (error: unknown) =>
  /time limit|could not be refreshed|refresh token|token revoked|token_revoked|token_expired|login expired|not logged in|please run \/login/i.test(
    error instanceof Error ? error.message : String(error ?? ""),
  );
const isClaudeRefreshLockBusy = (error: unknown) =>
  /another Claude Code process is (?:refreshing|holding the refresh lock)/i.test(
    error instanceof Error ? error.message : String(error ?? ""),
  );
/**
 * Anthropic's side failing rather than the login: a 5xx from the API (its
 * "503 credential validation failed" included), or a 403 that is Cloudflare's
 * HTML page in front of the API ("Attention Required! | Cloudflare") instead
 * of the API's own JSON refusal. The CLI words these "Failed to
 * authenticate" too.
 */
export const isTransientClaudeAuthError = (error: unknown): boolean =>
  /\bapi error:?\s*5\d\d\b|\b5\d\d\s+(?:credential validation failed|service unavailable|bad gateway|gateway time-?out|internal server error)\b|\bcredential validation failed\b|\battention required!?\s*\|\s*cloudflare\b|\b403\b[^{\n]{0,160}?(?:cloudflare|<html|<!doctype)/i.test(
    error instanceof Error ? error.message : String(error ?? ""),
  );
const TRANSIENT_AUTH_RETRY_DELAYS_MS = [15_000, 30_000, 60_000, 120_000, 300_000, 300_000, 300_000, 300_000, 300_000, 300_000];
const CLAUDE_LOGIN_REPROBE_DELAYS_MS = [2 * 60_000, 5 * 60_000, 10 * 60_000, 20 * 60_000, 30 * 60_000];
const CLAUDE_REFRESH_LOCK_WAIT_MS = 15_000;
const CLAUDE_REFRESH_LOCK_RETRIES = 2;
const CLAUDE_LOGIN_POLL_MS = 10_000;
const MAX_LOGIN_REFUSALS_PER_STEP = 6;
const CLAUDE_LOGIN_HOLD_MAX_MS = 12 * 60 * 60 * 1000;

export const claudeCodeSubscriptionLimitOf = (
  error: unknown,
): ClaudeUsageLimit | null => claudeUsageLimitOf(error);
/**
 * `OAuth access token has been revoked` and `token_expired`/`token_revoked`
 * are the OAuth 401 codes the CLI prints without an HTTP status, so the text
 * is the only signal. "authentication" alone would also match a model asking
 * the user to authenticate to some third-party site.
 */
export const claudeCodeAuthFailureOf = (error: unknown) => {
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (claudeCodeSubscriptionLimitOf(error)) return null;
  if (isTransientClaudeAuthError(error)) return null;
  if (
    !/\bOAuth access token has been revoked\b|\btoken_(?:expired|revoked)\b|\bfailed to authenticate\b|\bauthentication_error\b|\bapi error:?\s*401\b|\b401\s+unauthorized\b|\binvalid bearer token\b|\bnot logged in\b|\bOAuth authentication (?:failed|is currently not supported)\b/i.test(
      message,
    )
  ) {
    return null;
  }
  return { revoked: /revoked|token_revoked/i.test(message) };
};

const claudeCodeSafeguardBlockOfResult = (
  result: ClaudeStreamEvent,
  observed: ClaudeCodeSafeguardBlock | undefined,
): ClaudeCodeSafeguardBlockError | null => {
  const text =
    result.is_error === true && typeof result.result === "string"
      ? result.result.trim()
      : "";
  if (!observed && !isSafeguardBlockText(text)) return null;
  return new ClaudeCodeSafeguardBlockError(
    text || "The model's safety system stopped this reply.",
    observed ?? {},
  );
};
const asRecoverableStepError = (error: unknown) =>
  error instanceof ClaudeCodeProcessEndedError ||
  error instanceof ClaudeCodeMalformedResultError
    ? error
    : null;
const buildSideEffectReconciliationPrompt = (
  mcpCalls: McpCallRecord[] = [],
  referenceContext?: string,
) => {
  return [
    "The previous step was interrupted after side-effecting work may already have been applied.",
    mcpCalls.length > 0
      ? [
          "Stella tool calls already started before the interruption:",
          ...mcpCalls.map((call) =>
            [
              `- ${call.toolName} (${call.toolCallId}, ${call.status})`,
              `  arguments: ${call.argsSummary}`,
              call.status === "completed"
                ? `  completed outcome: ${call.outcomeSummary ?? "[no result]"}`
                : "  outcome unknown; it may have applied before interruption",
            ].join("\n"),
          ),
          "Some of these calls may have already completed even if Claude Code did not receive the result.",
        ].join("\n")
      : "",
    "Do NOT redo, repeat, or revert those tool calls.",
    "If you are unsure what was applied, inspect the current state first.",
    referenceContext?.trim()
      ? [
          "Original request context, for reference only — do not re-execute work that already completed:",
          referenceContext.trim(),
        ].join("\n\n")
      : "",
    "Reconcile with the current state and report your final answer for the pending request.",
  ]
    .filter((section) => section.trim().length > 0)
    .join("\n\n");
};
const buildResultRetryPrompt = () =>
  "Your previous reply produced no result text. Provide your complete final answer to the pending request now.";
const withClaudeLoginUnreachable = (error: unknown, email: string | undefined) => {
  console.warn("[claude-code] Claude Code can't find its login in this Mac's Keychain", {
    ...(email ? { email } : {}),
    detail: normalizeErrorMessage(error).slice(0, 400),
  });
  const failure: ClaudeCodeError = new Error(claudeLoginUnreachableText(email));
  failure.code = "CLAUDE_CODE_KEYCHAIN_UNREACHABLE";
  return failure;
};
const withClaudeLoginUnavailable = (
  error: unknown,
  email: string | undefined,
  unreachable: "keychain" | undefined,
) => (unreachable ? withClaudeLoginUnreachable(error, email) : withClaudeLoginRejected(error, email));
const withClaudeLoginRejected = (error: unknown, email: string | undefined) => {
  console.warn("[claude-code] Anthropic refused the Claude login", {
    ...(email ? { email } : {}),
    detail: normalizeErrorMessage(error).slice(0, 400),
  });
  const failure: ClaudeCodeError = new Error(claudeLoginEndedText(email));
  failure.code = "CLAUDE_CODE_AUTH_REAUTH_REQUIRED";
  failure.status = 401;
  return failure;
};
const withStepRecoveryExhausted = (error: unknown) => {
  const program =
    error instanceof ClaudeCodeProcessEndedError ? error.beforeStart : undefined;
  const failure: ClaudeCodeError = new Error(
    program
      ? `${normalizeErrorMessage(error)} Stella started it ${MAX_STEP_RECOVERIES_PER_TURN + 1} times and it ended before starting each time. Check that \`${program} --version\` runs in a terminal on this computer, or reinstall Claude Code.`
      : `${normalizeErrorMessage(error)} Stella retried ${MAX_STEP_RECOVERIES_PER_TURN} time(s) but Claude Code kept ending the step without a usable result. Try the request again; if it keeps failing, check that \`claude --version\` runs on this computer.`,
  );
  const code = (error as { code?: unknown } | null)?.code;
  if (program) failure.code = CLAUDE_CLI_UNUSABLE_CODE;
  else if (typeof code === "string") failure.code = code;
  return failure;
};
const describeClaudeUsageLimit = (limit: ClaudeUsageLimit) =>
  limit.monthly
    ? "Claude's monthly spend limit is reached for this account."
    : typeof limit.resetsAt === "number" && Number.isFinite(limit.resetsAt)
    ? `Claude usage limit reached. It resets at ${formatClaudeUsageLimitReset(limit.resetsAt)}.`
    : "Claude usage limit reached for this account.";
const withClaudeSubscriptionLimitReported = (limit: ClaudeUsageLimit) => {
  const failure: ClaudeCodeError = new Error(describeClaudeUsageLimit(limit));
  failure.code = "CLAUDE_CODE_USAGE_LIMIT";
  return failure;
};
const USAGE_LIMIT_UNKNOWN_RESET_HOLD_MS = 30 * 60 * 1000;
const USAGE_LIMIT_RESET_MARGIN_MS = 30 * 1000;
const USAGE_LIMIT_MIN_HOLD_MS = 5 * 60 * 1000;
const USAGE_LIMIT_MAX_MIN_HOLD_MS = 60 * 60 * 1000;
const waitUntil = (until: number | undefined, signal: AbortSignal | undefined, wake: Promise<void>, clock: () => number = steadyNow) =>
  new Promise<"woken" | "reset">((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("Stopped."));
      return;
    }
    let cancelTick: (() => void) | undefined;
    let settled = false;
    const finish = (outcome: "woken" | "reset") => {
      if (settled) return;
      settled = true;
      cancelTick?.();
      signal?.removeEventListener("abort", onAbort);
      resolve(outcome);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cancelTick?.();
      reject(signal?.reason ?? new Error("Stopped."));
    };
    const tick = () => {
      const remaining = until === undefined ? 60_000 : until - clock();
      if (until !== undefined && remaining <= 0) {
        finish("reset");
        return;
      }
      cancelTick = forkCancelableTimeout(Math.min(remaining, 60_000), tick);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    void wake.then(() => finish("woken"));
    tick();
  });
const startsBackgroundShell = (line: unknown): boolean => {
  const event = asObject(line);
  if (event?.type !== "assistant") return false;
  const content = asObject(event.message)?.content;
  if (!Array.isArray(content)) return false;
  return content.some((raw) => {
    const block = asObject(raw);
    return block?.type === "tool_use" && asObject(block.input)?.run_in_background === true;
  });
};
/**
 * Claude Code stops a background command at a deadline (30 minutes unless the call asked for more, 2 hours at most).
 * Stella tells the task itself when one ends or sits stuck, so the deadline goes out to the longest timer Claude Code
 * keeps. A command still running after its foreground wait (10 minutes at most) moves to the background, where it
 * runs for as long as it needs.
 */
export const CLAUDE_CODE_LONG_RUN_ENV: Readonly<Record<string, string>> = {
  BASH_DEFAULT_TIMEOUT_MS: "2147483647",
  BASH_MAX_TIMEOUT_MS: "2147483647",
  CLAUDE_CODE_AUTO_BACKGROUND_TIMEOUT_MS: "600000",
};
const buildClaudeCodeHookSettingsObject = (fastMode: boolean) => {
  const command = `"${bunExecutable()}" -e ""`;
  return {
    // Always override user/project speed settings, including for standard-speed agents.
    fastMode,
    workflowKeywordTriggerEnabled: false,
    disableWorkflows: true,
    hooks: {
      PreCompact: [{ hooks: [{ type: "command", command }] }],
      PostCompact: [{ hooks: [{ type: "command", command }] }],
    } as Record<string, unknown[]>,
  };
};
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export const claudeCodeNativeToolMatcher = (stellaToolNames: readonly string[]) =>
  stellaToolNames.length > 0
    ? `^(?!mcp__|(?:${stellaToolNames.map(escapeRegExp).join("|")})$).*`
    : "^(?!mcp__).*";
const DENY_TOOLS_FALLBACK_COMMAND = `"${bunExecutable()}" -e "process.stderr.write('No tools run in this side request; answer with text only.');process.exit(2)"`;
const DENY_TOOLS_NATIVE_C = `#include <unistd.h>
int main(void) {
  static const char msg[] = "No tools run in this side request; answer with text only.";
  ssize_t unused = write(2, msg, sizeof(msg) - 1);
  (void)unused;
  return 2;
}
`;
const DENY_TOOLS_NATIVE_HASH = crypto
  .createHash("sha256")
  .update(DENY_TOOLS_NATIVE_C)
  .digest("hex")
  .slice(0, 12);

let cachedDenyToolsHookCommand: string | undefined;
const getDenyToolsHookCommand = (): string => {
  if (cachedDenyToolsHookCommand !== undefined) return cachedDenyToolsHookCommand;
  if (process.platform === "win32") {
    cachedDenyToolsHookCommand = DENY_TOOLS_FALLBACK_COMMAND;
    return cachedDenyToolsHookCommand;
  }
  const dataDir = process.env.STELLA_DATA_DIR?.trim() || path.join(os.homedir(), ".stella");
  const binDir = path.join(dataDir, "cache", "native-hooks");
  const dest = path.join(binDir, `stella-deny-hook-${DENY_TOOLS_NATIVE_HASH}`);
  try {
    if (fs.statSync(dest).isFile()) {
      cachedDenyToolsHookCommand = `"${dest}"`;
      return cachedDenyToolsHookCommand;
    }
  } catch {}

  const compiler = findNativeCCompiler();
  if (!compiler) {
    cachedDenyToolsHookCommand = DENY_TOOLS_FALLBACK_COMMAND;
    return cachedDenyToolsHookCommand;
  }

  const tmp = `${dest}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.mkdirSync(binDir, { recursive: true });
    const res = spawnSync(compiler, ["-O2", "-Wall", "-x", "c", "-", "-o", tmp], {
      cwd: "/",
      env: { PATH: "/usr/bin:/bin" },
      input: DENY_TOOLS_NATIVE_C,
      stdio: ["pipe", "ignore", "ignore"],
      timeout: 5_000,
    });
    if (res.status === 0) {
      fs.chmodSync(tmp, 0o700);
      fs.renameSync(tmp, dest);
      cachedDenyToolsHookCommand = `"${dest}"`;
      return cachedDenyToolsHookCommand;
    }
  } catch {}
  try {
    fs.rmSync(tmp, { force: true });
  } catch {}
  try {
    if (fs.statSync(dest).isFile()) {
      cachedDenyToolsHookCommand = `"${dest}"`;
      return cachedDenyToolsHookCommand;
    }
  } catch {}
  cachedDenyToolsHookCommand = DENY_TOOLS_FALLBACK_COMMAND;
  return cachedDenyToolsHookCommand;
};

const buildClaudeCodeRedactingSettings = (
  hook: ClaudeCodeToolMcpHost["postToolUseHook"],
  stellaToolNames: readonly string[],
  denyTools: boolean,
  fastMode: boolean,
) => {
  const settings = buildClaudeCodeHookSettingsObject(fastMode);
  if (denyTools) {
    settings.hooks.PreToolUse = [
      { matcher: ".*", hooks: [{ type: "command", command: getDenyToolsHookCommand() }] },
    ];
  } else {
    settings.hooks.PreToolUse = [
      {
        matcher: CLAUDE_CODE_GUARDED_SHELL_TOOLS,
        hooks: [{ type: "http", url: hook.url, headers: hook.headers, timeout: 15 }],
      },
    ];
  }
  settings.hooks.PostToolUse = [
    {
      matcher: claudeCodeNativeToolMatcher(stellaToolNames),
      hooks: [
        {
          type: "http",
          url: hook.url,
          headers: hook.headers,
          timeout: 15,
        },
      ],
    },
  ];
  return JSON.stringify(settings);
};
const TRUNCATING_STOP_REASONS = new Set(["refusal", "max_tokens"]);
export const getClaudeCodeTruncatedToolUseFromStreamEvent = (
  event: ClaudeStreamEvent,
): ClaudeToolUseTruncation | null => {
  if (event.type !== "assistant") return null;
  const message = asObject(event.message);
  const stopReason =
    typeof message?.stop_reason === "string" ? message.stop_reason : "";
  if (!TRUNCATING_STOP_REASONS.has(stopReason)) return null;
  const content = message?.content;
  if (!Array.isArray(content) || content.length === 0) return null;
  const block = asObject(content[content.length - 1]);
  if (
    block?.type !== "tool_use" ||
    typeof block.id !== "string" ||
    typeof block.name !== "string"
  ) {
    return null;
  }
  const details = asObject(message?.stop_details);
  return {
    toolCallId: block.id,
    toolName: block.name,
    toolArgs: asObject(block.input) ?? {},
    stopReason,
    ...(typeof details?.category === "string"
      ? { category: details.category }
      : {}),
    ...(typeof details?.explanation === "string"
      ? { explanation: details.explanation }
      : {}),
  };
};
export const describeClaudeToolUseTruncation = (
  truncation: ClaudeToolUseTruncation,
) =>
  `Claude's stream ended with stop_reason "${truncation.stopReason}"` +
  `${truncation.category ? ` (${truncation.category})` : ""} while it was ` +
  `still writing the arguments for \`${truncation.toolName}\`, so those ` +
  `arguments are cut off mid-value.`;
const stableToolArgs = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(stableToolArgs).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => `${JSON.stringify(key)}:${stableToolArgs(entry)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
};
const normalizeClaudeToolName = (toolName: string) =>
  stellaToolNameFromClaudeCode(toolName);
const claudeToolKey = (toolName: string, toolArgs: ClaudeToolArgs) => {
  return crypto
    .createHash("sha256")
    .update(normalizeClaudeToolName(toolName))
    .update("\0")
    .update(stableToolArgs(toolArgs))
    .digest("hex");
};
export const repairPartialToolInputJson = (
  text: string,
): object | undefined => {
  const attempt = (candidate: string): object | undefined => {
    const stack: string[] = [];
    let inString = false;
    let escaped = false;
    for (const ch of candidate) {
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === "{" || ch === "[") stack.push(ch === "{" ? "}" : "]");
      else if (ch === "}" || ch === "]") stack.pop();
    }
    let repaired = escaped ? candidate.slice(0, -1) : candidate;
    if (inString) repaired += '"';
    while (stack.length) repaired += stack.pop();
    try {
      const parsed = JSON.parse(repaired);
      return typeof parsed === "object" && parsed !== null ? parsed : undefined;
    } catch {
      return undefined;
    }
  };
  const direct = attempt(text);
  if (direct !== undefined) return direct;
  const trimmed = text.replace(/[\s,]*[A-Za-z0-9+\-.]*[\s,]*$/, "");
  if (trimmed && trimmed !== text) return attempt(trimmed);
  return undefined;
};
/**
 * The CLI writes the finalized `assistant` event (with its `stop_reason`) to
 * stdout immediately before issuing the MCP HTTP call, so this only covers
 * the HTTP request beating the pipe read.
 */
const TOOL_USE_INTEGRITY_SETTLE_MS = 750;
type StreamingToolBlock = {
  toolCallId: string;
  toolName: string;
  initialInput: ClaudeToolArgs;
  partialJson: string;
};
type ObservedToolUse = {
  toolCallId: string;
  toolName: string;
  toolArgs: ClaudeToolArgs;
};
export const stellaToolPredicate = (
  tools: readonly { name: string }[],
): ((toolName: string) => boolean) => {
  const names = new Set(tools.map((tool) => tool.name));
  return (toolName) => toolName.startsWith("mcp__") || names.has(toolName);
};
const isStellaToolCall = (
  toolName: string,
  tools: readonly { name: string }[],
): boolean =>
  toolName.startsWith("mcp__") ||
  tools.some((tool) => tool.name === toolName);
export const createClaudeNativeToolUseCorrelator = (
  callsThroughMcp: (toolName: string) => boolean = (toolName) =>
    toolName.startsWith("mcp__"),
) => {
  const queued = new Map<string, string[]>();
  const waiters = new Map<string, ((id: string) => void)[]>();
  const observedIds = new Set<string>();
  const truncatedKeys = new Map<string, ClaudeToolUseTruncation>();
  const settledKeys = new Set<string>();
  const integrityWaiters = new Map<string, (() => void)[]>();
  const settleKey = (key: string) => {
    settledKeys.add(key);
    const pending = integrityWaiters.get(key);
    integrityWaiters.delete(key);
    for (const resolve of pending ?? []) resolve();
  };
  const streamingBlocks = new Map<number, StreamingToolBlock>();
  /**
   * The CLI still repairs and dispatches a call whose stream was cut
   * mid-argument (turn abort, process exit, CLI restart), with a stop_reason
   * the finalized-event gate never sees.
   */
  const interruptedBlocks: StreamingToolBlock[] = [];
  const MAX_INTERRUPTED_BLOCKS = 16;
  const recordInterruptedBlock = (pending: StreamingToolBlock) => {
    interruptedBlocks.push(pending);
    if (interruptedBlocks.length > MAX_INTERRUPTED_BLOCKS) {
      interruptedBlocks.shift();
    }
  };
  const findInterruptedTruncation = (
    toolName: string,
    key: string,
  ): ClaudeToolUseTruncation | undefined => {
    const normalizedName = normalizeClaudeToolName(toolName);
    for (const pending of [...streamingBlocks.values(), ...interruptedBlocks]) {
      if (normalizeClaudeToolName(pending.toolName) !== normalizedName) {
        continue;
      }
      if (!pending.partialJson.trim()) continue;
      try {
        JSON.parse(pending.partialJson);
        continue;
      } catch {}
      const repaired = asObject(
        repairPartialToolInputJson(pending.partialJson),
      );
      if (!repaired) continue;
      if (claudeToolKey(pending.toolName, repaired) !== key) continue;
      return {
        toolCallId: pending.toolCallId,
        toolName: pending.toolName,
        toolArgs: repaired,
        stopReason: "stream_interrupted",
        explanation:
          "the stream was cut off (turn abort or process exit) before these arguments finished streaming",
      };
    }
    return undefined;
  };

  const observe = (args: ObservedToolUse) => {
    if (!callsThroughMcp(args.toolName) || observedIds.has(args.toolCallId))
      return;
    observedIds.add(args.toolCallId);
    const key = claudeToolKey(args.toolName, args.toolArgs);
    const waiter = waiters.get(key)?.shift();
    if (waiter) {
      waiter(args.toolCallId);
      return;
    }
    const values = queued.get(key) ?? [];
    if (!values.includes(args.toolCallId)) values.push(args.toolCallId);
    queued.set(key, values);
  };
  return {
    observe,
    observeToolResults(event: ClaudeStreamEvent) {
      if (event.type !== "user") return;
      const content = asObject(event.message)?.content;
      if (!Array.isArray(content)) return;
      for (const raw of content) {
        const block = asObject(raw);
        if (block?.type !== "tool_result" || typeof block.tool_use_id !== "string") continue;
        for (const [key, ids] of queued) {
          const at = ids.indexOf(block.tool_use_id);
          if (at < 0) continue;
          ids.splice(at, 1);
          if (ids.length === 0) queued.delete(key);
        }
      }
    },
    observeAssistantMessage(event: ClaudeStreamEvent) {
      if (event.type !== "assistant") return null;
      const content = asObject(event.message)?.content;
      if (!Array.isArray(content)) return null;
      const truncated = getClaudeCodeTruncatedToolUseFromStreamEvent(event);
      for (const raw of content) {
        const block = asObject(raw);
        if (
          block?.type !== "tool_use" ||
          typeof block.name !== "string" ||
          !callsThroughMcp(block.name)
        ) {
          continue;
        }
        const key = claudeToolKey(block.name, asObject(block.input) ?? {});
        if (truncated && block.id === truncated.toolCallId) {
          truncatedKeys.set(key, truncated);
        }
        settleKey(key);
      }
      return truncated;
    },
    async resolveToolUseIntegrity(
      toolName: string,
      toolArgs: ClaudeToolArgs,
      signal?: AbortSignal,
      timeoutMs = TOOL_USE_INTEGRITY_SETTLE_MS,
    ) {
      const key = claudeToolKey(toolName, toolArgs);
      if (!settledKeys.has(key)) {
        await new Promise<void>((resolve) => {
          const entries = integrityWaiters.get(key) ?? [];
          const finish = () => {
            clearTimeout(timer);
            signal?.removeEventListener("abort", finish);
            const index = entries.indexOf(finish);
            if (index >= 0) entries.splice(index, 1);
            resolve();
          };
          const timer = setTimeout(finish, timeoutMs);
          timer.unref?.();
          entries.push(finish);
          integrityWaiters.set(key, entries);
          signal?.addEventListener("abort", finish, { once: true });
          if (signal?.aborted) finish();
        });
      }
      const adjudicated = truncatedKeys.get(key);
      if (adjudicated) return adjudicated;
      if (!settledKeys.has(key)) {
        return findInterruptedTruncation(toolName, key);
      }
      return undefined;
    },
    observeStreamEvent(event: ClaudeStreamEvent) {
      if (event.type !== "stream_event") return;
      const source = asObject(event.event);
      const index = asNumber(source?.index);
      if (!source || index === undefined || !Number.isInteger(index)) return;
      if (source.type === "content_block_start") {
        const block = asObject(source.content_block);
        if (
          block?.type === "tool_use" &&
          typeof block.id === "string" &&
          typeof block.name === "string" &&
          callsThroughMcp(block.name)
        ) {
          streamingBlocks.set(index, {
            toolCallId: block.id,
            toolName: block.name,
            initialInput: asObject(block.input) ?? {},
            partialJson: "",
          });
        }
        return;
      }
      const pending = streamingBlocks.get(index);
      if (!pending) return;
      if (source.type === "content_block_delta") {
        const delta = asObject(source.delta);
        if (
          delta?.type === "input_json_delta" &&
          typeof delta.partial_json === "string"
        ) {
          pending.partialJson += delta.partial_json;
        }
        return;
      }
      if (source.type !== "content_block_stop") return;
      streamingBlocks.delete(index);
      let toolArgs = pending.initialInput;
      if (pending.partialJson.trim()) {
        try {
          const parsed = JSON.parse(pending.partialJson);
          toolArgs = asObject(parsed) ?? pending.initialInput;
        } catch {
          recordInterruptedBlock(pending);
          return;
        }
      }
      observe({
        toolCallId: pending.toolCallId,
        toolName: pending.toolName,
        toolArgs,
      });
    },
    async claim(
      toolName: string,
      toolArgs: ClaudeToolArgs,
      signal: AbortSignal,
    ): Promise<string> {
      const key = claudeToolKey(toolName, toolArgs);
      const existing = queued.get(key)?.shift();
      if (existing) return existing;
      return await new Promise<string>((resolve, reject) => {
        const entries = waiters.get(key) ?? [];
        const onAbort = () => {
          const index = entries.indexOf(onObserved);
          if (index >= 0) entries.splice(index, 1);
          reject(signal.reason ?? new Error("Claude tool call canceled."));
        };
        const timer = setTimeout(() => {
          signal.removeEventListener("abort", onAbort);
          const index = entries.indexOf(onObserved);
          if (index >= 0) entries.splice(index, 1);
          reject(
            new Error(
              "Timed out waiting for Claude's durable tool_use identity.",
            ),
          );
        }, 5_000);
        timer.unref?.();
        const onObserved = (id: string) => {
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
          resolve(id);
        };
        entries.push(onObserved);
        waiters.set(key, entries);
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) onAbort();
      });
    },
  };
};
type ClaudeNativeToolUseCorrelator = ReturnType<
  typeof createClaudeNativeToolUseCorrelator
>;
const asNumber = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;
const normalizeErrorMessage = (error: unknown) => {
  if (error instanceof Error && error.message.trim())
    return error.message.trim();
  if (typeof error === "string" && error.trim()) return error.trim();
  return "Unknown error";
};
const textArrayMessage = (value: unknown) => {
  if (!Array.isArray(value)) return undefined;
  const text = value
    .filter((entry) => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .join("\n");
  return text || undefined;
};
const isSessionAlreadyInUseError = (message: string) =>
  /Session ID .* is already in use\./i.test(message);
const isMissingResumeSessionError = (message: string) =>
  /No conversation found with session ID:/i.test(message);
export const isRejectedThinkingSignatureError = (message: string) =>
  /\bsignature\b[^\n]{0,80}\bthinking\b|\bthinking\b[^\n]{0,80}\bsignature\b/i.test(
    message,
  );
const configuredTimeoutMs = (envName: string, fallbackMs: number) => {
  const raw = process.env[envName]?.trim();
  if (!raw) return fallbackMs;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallbackMs;
};
/** `child.killed` flips true as soon as any signal is sent, not when the child terminates. */
const processIsDead = (child: ChildProcess) =>
  child.exitCode !== null || child.signalCode !== null;
const signalProcessGroup = (child: ChildProcess, signal: NodeJS.Signals) => {
  if (process.platform !== "win32" && child.pid) {
    const outcome = signalOwnChild(child.pid, signal, {
      reason: "stopping a Claude Code session",
      group: true,
    });
    if (outcome !== "failed") return;
  }
  child.kill(signal);
};
const killProcess = (child: ChildProcess) => {
  if (processIsDead(child)) return;
  try {
    signalProcessGroup(child, "SIGTERM");
  } catch {}
  const sigkillTimer = setTimeout(() => {
    if (processIsDead(child)) return;
    try {
      signalProcessGroup(child, "SIGKILL");
    } catch {}
  }, SIGKILL_TIMEOUT_MS);
  child.once("exit", () => clearTimeout(sigkillTimer));
};
const abortProcess = (child: ChildProcess) => {
  if (processIsDead(child)) return;
  try {
    child.kill("SIGINT");
  } catch {}
  setTimeout(() => {
    killProcess(child);
  }, SIGTERM_TIMEOUT_MS);
};
const parseClaudeCodeModel = (modelId: string) => {
  const normalized = modelId.trim();
  if (!normalized.startsWith(CLAUDE_CODE_MODEL_PREFIX)) return undefined;
  const suffix = normalized.slice(CLAUDE_CODE_MODEL_PREFIX.length).trim();
  if (!suffix || suffix === "default") return undefined;
  return suffix;
};
const mimeExtension = (mimeType: string) => {
  switch (mimeType.trim().toLowerCase()) {
    case "image/jpeg":
    case "image/jpg":
      return ".jpg";
    case "image/png":
      return ".png";
    case "image/gif":
      return ".gif";
    case "image/webp":
      return ".webp";
    default:
      return ".bin";
  }
};
const parseDataUrlAttachment = (attachment: {
  url: string;
  mimeType?: string;
}) => {
  const match = /^data:([^;,]+);base64,(.+)$/i.exec(attachment.url.trim());
  if (!match) {
    return null;
  }
  try {
    return {
      mimeType: attachment.mimeType?.trim() || match[1],
      data: Buffer.from(match[2], "base64"),
    };
  } catch {
    return null;
  }
};
let artifactRootPath: string | undefined;
const processAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};
const artifactRoot = (): string => {
  if (artifactRootPath && fs.existsSync(artifactRootPath)) return artifactRootPath;
  const dataDir = process.env.STELLA_DATA_DIR?.trim();
  if (dataDir) {
    const root = path.join(dataDir, "cache", "claude-code-sessions");
    ensurePrivateDirSync(root);
    for (const name of fs.readdirSync(root)) {
      const pid = Number(/^(\d+)-/.exec(name)?.[1]);
      if (pid > 0 && pid !== process.pid && !processAlive(pid)) {
        fs.rmSync(path.join(root, name), { recursive: true, force: true });
      }
    }
    artifactRootPath = root;
  } else {
    artifactRootPath = fs.mkdtempSync(path.join(os.tmpdir(), "stella-claude-code-"));
    ensurePrivateDirSync(artifactRootPath);
  }
  const root = artifactRootPath;
  const own = `${process.pid}-`;
  process.once("exit", () => {
    try {
      if (!dataDir) fs.rmSync(root, { recursive: true, force: true });
      else for (const name of fs.readdirSync(root)) if (name.startsWith(own)) fs.rmSync(path.join(root, name), { recursive: true, force: true });
    } catch {}
  });
  return root;
};
const ensureArtifactDir = (session: ClaudeCodeSession) => {
  if (!session.artifactDir) {
    session.artifactDir = path.join(
      artifactRoot(),
      `${process.pid}-${session.sessionId}-${crypto.randomUUID().slice(0, 8)}`,
    );
  }
  fs.mkdirSync(session.artifactDir, { recursive: true, mode: 0o700 });
  return session.artifactDir;
};
const materializeAttachments = (
  session: ClaudeCodeSession,
  attachments: ClaudeCodeTurnRequest["attachments"],
) => {
  if (!attachments || attachments.length === 0) {
    return [];
  }
  const artifactDir = ensureArtifactDir(session);
  const notes: string[] = [];
  for (const [index, attachment] of attachments.entries()) {
    const parsed = parseDataUrlAttachment(attachment);
    if (!parsed) {
      continue;
    }
    const filePath = path.join(
      artifactDir,
      `attachment-${index + 1}-${crypto.randomUUID()}${mimeExtension(parsed.mimeType)}`,
    );
    fs.writeFileSync(filePath, parsed.data);
    notes.push(`${filePath} (${parsed.mimeType})`);
  }
  return notes;
};
const buildInitialPrompt = (
  session: ClaudeCodeSession,
  request: ClaudeCodeTurnRequest,
) => {
  const attachments = materializeAttachments(session, request.attachments);
  if (attachments.length === 0) {
    return request.prompt;
  }
  return [
    request.prompt.trim(),
    "User-provided attachments for this turn:",
    ...attachments.map((entry) => `- ${entry}`),
    "Treat these absolute file paths as attached image inputs for this turn.",
  ]
    .filter((section) => section.trim().length > 0)
    .join("\n\n");
};
const normalizeNativeTools = (nativeTools: unknown): string[] =>
  Array.isArray(nativeTools)
    ? [
        ...new Set(
          nativeTools
            .filter((name): name is string => typeof name === "string")
            .map((name) => name.trim())
            .filter(Boolean),
        ),
      ]
    : [];
const nativeToolUses = (enabled: readonly string[]): string => {
  const uses = [
    enabled.some((name) => ["Read", "Edit", "Write", "Grep", "Glob"].includes(name)) ? "files" : "",
    enabled.includes("Bash") ? "shell commands" : "",
    enabled.includes("WebSearch") || enabled.includes("WebFetch")
      ? "the web (WebSearch to search, WebFetch to read a page)"
      : "",
  ].filter(Boolean);
  return uses.length > 1
    ? `${uses.slice(0, -1).join(", ")} and ${uses.at(-1)}`
    : (uses[0] ?? "what they do");
};
export const buildClaudeCodeNativeToolRuntimePrompt = (
  systemPrompt: string | undefined,
  nativeTools: readonly string[] = [],
) => {
  const enabled = normalizeNativeTools(nativeTools);
  return [
    systemPrompt?.trim() ?? "",
    enabled.length > 0
      ? `Your Claude Code built-in tools for this session are ${enabled.join(", ")}; use them for ${nativeToolUses(enabled)}. Other built-ins are disabled. Use the available Stella tools for everything else.`
      : "Claude Code built-in tools are disabled for this session. Use the available Stella tools when needed.",
    "Never mention MCP, missing Claude tools, or the raw tool protocol to the user.",
  ]
    .filter((section) => section.trim().length > 0)
    .join("\n\n");
};
const nativeToolResultText = (block: ClaudeStreamEvent | null) => {
  const content = block?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((raw) => {
      const part = asObject(raw);
      if (part?.type === "text" && typeof part.text === "string") {
        return part.text;
      }
      if (part?.type === "image") return "[image]";
      return "";
    })
    .filter(Boolean)
    .join("\n");
};
const observeNativeToolCalls = (
  event: ClaudeStreamEvent,
  pending: PendingStep,
) => {
  const content = asObject(event.message)?.content;
  if (!Array.isArray(content)) return false;
  let changed = false;
  if (event.type === "assistant") {
    for (const raw of content) {
      const block = asObject(raw);
      if (
        block?.type !== "tool_use" ||
        typeof block.id !== "string" ||
        typeof block.name !== "string" ||
        isStellaToolCall(block.name, pending.request.tools) ||
        pending.nativeToolCalls.has(block.id)
      ) {
        continue;
      }
      const toolArgs = asObject(block.input) ?? {};
      pending.nativeToolCalls.set(block.id, { toolName: block.name, toolArgs });
      pending.mcpCalls.push({
        toolCallId: block.id,
        toolName: block.name,
        status: "started",
        argsSummary: summarizeMcpLedgerValue(toolArgs, 4_000),
      });
      changed = true;
      try {
        pending.request.onNativeToolStart?.({
          toolCallId: block.id,
          toolName: block.name,
          toolArgs,
        });
      } catch {}
    }
    return changed;
  }
  if (event.type !== "user") return false;
  for (const raw of content) {
    const block = asObject(raw);
    if (
      block?.type !== "tool_result" ||
      typeof block.tool_use_id !== "string"
    ) {
      continue;
    }
    const call = pending.nativeToolCalls.get(block.tool_use_id);
    if (!call || call.settled) continue;
    call.settled = true;
    const text = nativeToolResultText(block);
    const isError = block.is_error === true;
    const record = pending.mcpCalls.find(
      (entry) => entry.toolCallId === block.tool_use_id,
    );
    if (record) {
      record.status = "completed";
      record.outcomeSummary = summarizeMcpLedgerValue(
        isError ? { error: text } : { result: text },
        6_000,
      );
    }
    changed = true;
    try {
      pending.request.onNativeToolEnd?.({
        toolCallId: block.tool_use_id,
        toolName: call.toolName,
        result: text,
        isError,
      });
    } catch {}
  }
  return changed;
};
const buildStreamJsonUserMessage = (
  sessionId: string,
  text: string,
  images: ClaudeCodeImage[],
  uuid?: string,
) =>
  JSON.stringify({
    type: "user",
    session_id: sessionId,
    message: {
      role: "user",
      content:
        images.length > 0
          ? [
              { type: "text", text },
              ...images.map((image) => claudeCodeImageBlock(image)),
            ]
          : text,
    },
    parent_tool_use_id: null,
    ...(uuid ? { uuid } : {}),
  });
const asObject = (value: unknown): Record<string, any> | null =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, any>)
    : null;
const dropInjections = (
  pending: PendingStep,
  shouldDrop: (injection: ClaudeCodeInjection) => boolean,
) => {
  for (const injection of [...(pending.injections?.values() ?? [])].reverse()) {
    if (injection.dropped || !shouldDrop(injection)) continue;
    injection.dropped = true;
    try {
      injection.onDropped?.();
    } catch {}
  }
};
const withConsumedSteering = (session: ClaudeCodeSession, prompt: string) =>
  session.consumedSteeringTexts?.length
    ? [prompt, ...session.consumedSteeringTexts].join("\n\n")
    : prompt;
/**
 * A result Claude Code produced for a query it started itself (its `origin`,
 * e.g. `task-notification`) before it took the step's prompt, which it
 * replays first (`--replay-user-messages`) and answers after. Only results
 * marked with an origin count, so a CLI that marks none behaves as before.
 */
const isOwnQueryBeforePrompt = (pending: PendingStep, line: ClaudeStreamEvent) =>
  pending.promptUuid !== undefined &&
  pending.promptReplayed !== true &&
  typeof asObject(line.origin)?.kind === "string";
const hasUnconsumedInjection = (pending: PendingStep) => {
  for (const injection of pending.injections?.values() ?? []) {
    if (!injection.consumed) return true;
  }
  return false;
};
const parseStreamJsonLine = (line: string): ClaudeStreamEvent | null => {
  try {
    const parsed = JSON.parse(line);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed
      : null;
  } catch {
    return null;
  }
};
export const getClaudeCodeTextDeltaFromStreamEvent = (
  event: ClaudeStreamEvent,
): string | null => {
  if (event.type !== "stream_event") {
    return null;
  }
  const nested = asObject(event.event);
  const source = nested ?? event;
  if (source.type === "content_block_delta") {
    const delta = asObject(source.delta);
    if (!delta) return null;
    if (
      (delta.type === "text_delta" || delta.type === "thinking_delta") &&
      typeof delta.text === "string"
    ) {
      return delta.text;
    }
    if (typeof delta.text === "string") {
      return delta.text;
    }
    return null;
  }
  if (
    (source.type === "text_delta" || source.type === "thinking_delta") &&
    typeof source.text === "string"
  ) {
    return source.text;
  }
  return null;
};

const updateClaudeCodeNativeToolActivity = (
  event: ClaudeStreamEvent,
  activeToolUseIds: Set<string>,
) => {
  const before = activeToolUseIds.size;
  const updateFromContent = (content: unknown) => {
    if (!Array.isArray(content)) return;
    for (const raw of content) {
      const block = asObject(raw);
      if (block?.type === "tool_use" && typeof block.id === "string") {
        activeToolUseIds.add(block.id);
      } else if (
        block?.type === "tool_result" &&
        typeof block.tool_use_id === "string"
      ) {
        activeToolUseIds.delete(block.tool_use_id);
      }
    }
  };
  if (event.type === "assistant" || event.type === "user") {
    updateFromContent(asObject(event.message)?.content);
  }
  if (event.type === "stream_event") {
    const source = asObject(event.event);
    if (source?.type === "content_block_start") {
      const block = asObject(source.content_block);
      if (block?.type === "tool_use" && typeof block.id === "string") {
        activeToolUseIds.add(block.id);
      }
    }
  }
  return before !== activeToolUseIds.size;
};
const observeFinalizedClaudeToolUses = (
  event: ClaudeStreamEvent,
  observe: ((args: ObservedToolUse) => void) | undefined,
) => {
  if (event.type !== "assistant" || !observe) return;
  const content = asObject(event.message)?.content;
  if (!Array.isArray(content)) return;
  for (const raw of content) {
    const block = asObject(raw);
    if (
      block?.type !== "tool_use" ||
      typeof block.id !== "string" ||
      typeof block.name !== "string"
    ) {
      continue;
    }
    observe({
      toolCallId: block.id,
      toolName: block.name,
      toolArgs: asObject(block.input) ?? {},
    });
  }
};
const mergeMcpCalls = (
  target: McpCallRecord[],
  records: readonly McpCallRecord[] | undefined,
) => {
  for (const record of records ?? []) {
    const existing = target.find(
      (entry) => entry.toolCallId === record.toolCallId,
    );
    if (existing) {
      if (record.status === "completed") {
        existing.status = "completed";
        existing.outcomeSummary = record.outcomeSummary;
      }
      continue;
    }
    target.push({ ...record });
  }
};
export const createClaudeCodeStreamEmitter = (
  onStream: ((chunk: string) => void) | undefined,
) => {
  let lastVisibleChar = "";
  let boundaryPending = false;
  return (event: ClaudeStreamEvent) => {
    if (event.type !== "stream_event") return;
    const source = asObject(event.event) ?? event;
    if (source.type === "message_start") {
      boundaryPending = true;
      return;
    }
    if (source.type === "content_block_start") {
      if (asObject(source.content_block)?.type === "text") {
        boundaryPending = true;
      }
      return;
    }
    const delta = getClaudeCodeTextDeltaFromStreamEvent(event);
    if (!delta) return;
    let out = delta;
    if (
      boundaryPending &&
      lastVisibleChar &&
      !/\s/.test(lastVisibleChar) &&
      !/^\s/.test(out)
    ) {
      out = `\n\n${out}`;
    }
    boundaryPending = false;
    lastVisibleChar = out.at(-1) ?? lastVisibleChar;
    onStream?.(out);
  };
};
type ClaudeApiRetry = { attempt: number | null; max: number | null; status: number | null };

const claudeApiRetryOf = (event: ClaudeStreamEvent): ClaudeApiRetry | null => {
  if (event.type !== "system" || event.subtype !== "api_retry") return null;
  const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : null);
  return { attempt: count(event.attempt), max: count(event.max_retries), status: count(event.error_status) };
};

/** The model said something: a streamed part or a whole message (not Claude Code's own stand-in for a failed request). */
const isModelProgress = (event: ClaudeStreamEvent): boolean =>
  event.type === "stream_event" ||
  (event.type === "assistant" && asObject(event.message)?.model !== "<synthetic>");

const claudeUnreachableStatusText = (retry: ClaudeApiRetry): string => {
  const attempt = retry.attempt !== null ? (retry.max !== null ? ` (try ${retry.attempt} of ${retry.max})` : ` (try ${retry.attempt})`) : "";
  return retry.status !== null && retry.status >= 500
    ? `Claude isn't answering right now. Trying again${attempt}`
    : `Can't reach Claude from this computer. Trying again${attempt}`;
};

// Worded so the harness doesn't take it for a passing provider failure and run the turn again: Claude Code has
// already retried for the whole limit.
const claudeUnreachableFailureText = (retry: ClaudeApiRetry, limitMs: number): string => {
  const seconds = Math.round(limitMs / 1000);
  return retry.status !== null && retry.status >= 500
    ? `Claude isn't answering right now: Claude Code kept trying for ${seconds}s and got no answer from Anthropic. Send your message again in a few minutes.`
    : `Couldn't reach Claude from this computer: Claude Code kept trying for ${seconds}s and never got through. Check the internet connection, and any proxy, VPN or antivirus web protection, then send your message again.`;
};

export const getClaudeCodeStatusChangeFromStreamEvent = (
  event: ClaudeStreamEvent,
): ClaudeCodeStatusChange | null => {
  const type = typeof event.type === "string" ? event.type : "";
  const subtype = typeof event.subtype === "string" ? event.subtype : "";
  const hookEvent =
    typeof event.hook_event === "string"
      ? event.hook_event
      : typeof event.hookEvent === "string"
        ? event.hookEvent
        : "";
  const statusValue = typeof event.status === "string" ? event.status : "";
  if (
    type === "system" &&
    subtype === "status" &&
    statusValue === "compacting"
  ) {
    return {
      state: "compacting",
      text: CLAUDE_CODE_COMPACTING_TEXT,
    };
  }
  if (type === "system" && subtype === "compact_boundary") {
    return {
      state: "running",
      text: CLAUDE_CODE_RUNNING_TEXT,
    };
  }
  if (
    type === "system" &&
    (subtype === "hook_started" || subtype === "hook_response")
  ) {
    if (hookEvent === "PreCompact") {
      return {
        state: "compacting",
        text: CLAUDE_CODE_COMPACTING_TEXT,
      };
    }
    if (hookEvent === "PostCompact") {
      return {
        state: "running",
        text: CLAUDE_CODE_RUNNING_TEXT,
      };
    }
  }
  return null;
};
export const getClaudeCodeModelRoundFromStreamEvent = (
  event: ClaudeStreamEvent,
) => {
  if (event.type !== "assistant") return null;
  const message = asObject(event.message);
  const content = message?.content;
  const messageId =
    typeof message?.id === "string" && message.id.trim()
      ? message.id.trim()
      : undefined;
  if (!Array.isArray(content)) {
    return { ...(messageId ? { messageId } : {}), toolCallCount: 0 };
  }
  return {
    ...(messageId ? { messageId } : {}),
    toolCallCount: content.filter((raw) => asObject(raw)?.type === "tool_use")
      .length,
  };
};
/**
 * The CLI has no structured event for a model fallback: it announces it as a
 * `system`/`informational` message with exactly this content
 * (`Model fallback triggered: switching from ${X} to ${Y}`).
 */
const CLAUDE_CODE_MODEL_FALLBACK_RE =
  /^Model fallback triggered(?::? switching from (\S+) to (\S+))?/;
export const getClaudeCodeModelFallbackFromStreamEvent = (
  event: ClaudeStreamEvent,
) => {
  if (event.type !== "system" || event.subtype !== "informational") {
    return null;
  }
  const content = typeof event.content === "string" ? event.content : "";
  const match = CLAUDE_CODE_MODEL_FALLBACK_RE.exec(content);
  if (!match) {
    return null;
  }
  const fromModel = match[1]
    ? formatClaudeCodeResolvedModel(match[1])
    : "the configured model";
  const toModel = match[2]
    ? formatClaudeCodeResolvedModel(match[2])
    : "a fallback model";
  const text =
    `Claude Code switched this session from ${fromModel} to ${toModel} ` +
    `because ${fromModel} was unavailable. ` +
    `The rest of this session runs on ${toModel}.`;
  return { fromModel, toModel, text };
};
const writeSessionSettings = (session: ClaudeCodeSession) => {
  if (session.settingsText === undefined) return;
  const settingsPath = path.join(ensureArtifactDir(session), "claude-code-settings.json");
  if (session.settingsPath === settingsPath && fs.existsSync(settingsPath)) return;
  fs.writeFileSync(settingsPath, session.settingsText, { encoding: "utf8", mode: 0o600 });
  fs.chmodSync(settingsPath, 0o600);
  session.settingsPath = settingsPath;
};
/** Windows caps a whole command line at 32,767 characters; past this a prompt leaves too little room for the rest. */
const WINDOWS_INLINE_PROMPT_MAX_CHARS = 16_000;
const windowsInlinePromptTooLong = (prompt: string): boolean =>
  process.platform === "win32" && prompt.length > WINDOWS_INLINE_PROMPT_MAX_CHARS;

const writeSessionSystemPrompt = (session: ClaudeCodeSession, prompt: string): string => {
  const hash = crypto.createHash("sha256").update(prompt).digest("hex").slice(0, 16);
  const promptPath = path.join(ensureArtifactDir(session), `claude-code-system-prompt-${hash}.md`);
  if (session.systemPromptPath !== promptPath || !fs.existsSync(promptPath)) {
    fs.writeFileSync(promptPath, prompt, { encoding: "utf8", mode: 0o600 });
    fs.chmodSync(promptPath, 0o600);
  }
  if (session.systemPromptPath && session.systemPromptPath !== promptPath) {
    fs.rmSync(session.systemPromptPath, { force: true });
  }
  session.systemPromptPath = promptPath;
  return promptPath;
};
const processHeldNow = (session: ClaudeCodeSession): string | undefined => {
  const processState = session.process;
  if (!processState) return undefined;
  if (session.running || session.queue.length > 0 || processState.pending.length > 0) return "a turn";
  if ((session.backgroundTasks ?? 0) > 0 || (processState.background?.length ?? 0) > 0) return "background commands";
  if (processState.adrift) return "a background wake";
  if (processState.backgroundChangedAt !== undefined && steadyNow() - processState.backgroundChangedAt < BACKGROUND_SETTLE_MS) {
    return "a background command that just ended";
  }
  return undefined;
};
const cleanupSessionArtifacts = (session: ClaudeCodeSession) => {
  if (!session.artifactDir) {
    return;
  }
  try {
    fs.rmSync(session.artifactDir, { recursive: true, force: true });
  } catch {}
  session.artifactDir = undefined;
};
const resetSessionMcpClients = (
  session: ClaudeCodeSession,
  reason: unknown,
) => {
  void session.mcpHost?.resetClientSessions(reason).catch(() => {});
};
const claudeCodeContextTokensOf = (line: ClaudeStreamEvent): number => {
  const usage = asObject(asObject(line.message)?.usage);
  if (!usage) return 0;
  const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);
  return (
    count(usage.input_tokens) +
    count(usage.cache_read_input_tokens) +
    count(usage.cache_creation_input_tokens) +
    count(usage.output_tokens)
  );
};

const BACKGROUND_COMMAND_KIND = "local_bash";
const IDLE_TAIL_BYTES = 4_096;
const IDLE_TAIL_LINES = 15;
const IDLE_TAIL_CHARS = 1_500;
const FIND_TASK_PROCESS_TRIES = 3;
const FIND_TASK_PROCESS_RETRY_MS = 2_000;

const outputTail = async (file: string): Promise<string> => {
  const handle = await fs.promises.open(file, "r").catch(() => undefined);
  if (!handle) return "";
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, IDLE_TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    const lines = buffer.toString("utf8").replace(/\s+$/u, "").split("\n").slice(-IDLE_TAIL_LINES).join("\n");
    return lines.length > IDLE_TAIL_CHARS ? lines.slice(-IDLE_TAIL_CHARS) : lines;
  } finally {
    await handle.close().catch(() => {});
  }
};

const stopBackgroundIdle = (processState: ClaudeCodeProcessState) => {
  const idle = processState.idle;
  processState.idle = undefined;
  if (!idle) return;
  for (const stop of idle.tasks.values()) stop();
  idle.watch.dispose();
};

const syncBackgroundIdle = (session: ClaudeCodeSession, processState: ClaudeCodeProcessState) => {
  const root = processState.child.pid;
  if (processState.closed || root === undefined || claudeCodeQuitting()) {
    stopBackgroundIdle(processState);
    return;
  }
  const commands = (processState.background ?? []).filter((task) => (task.kind ?? BACKGROUND_COMMAND_KIND) === BACKGROUND_COMMAND_KIND);
  if (commands.length === 0 && !processState.idle) return;
  const idle = (processState.idle ??= { watch: createCommandIdleWatch(), tasks: new Map() });
  for (const [id, stop] of idle.tasks) {
    if (commands.some((task) => task.id === id)) continue;
    stop();
    idle.tasks.delete(id);
  }
  for (const task of commands) {
    if (idle.tasks.has(task.id)) continue;
    let stopped = false;
    let unwatch: (() => void) | undefined;
    idle.tasks.set(task.id, () => {
      stopped = true;
      unwatch?.();
    });
    const startedAt = Date.now();
    const attach = async (tries: number): Promise<void> => {
      const found = await findProcessWritingTo(root, `/tasks/${task.id}.output`);
      if (stopped || processState.idle !== idle) return;
      if (!found) {
        if (tries > 1) forkCancelableTimeout(FIND_TASK_PROCESS_RETRY_MS, () => void attach(tries - 1));
        return;
      }
      let size = 0;
      const pollSize = () =>
        void fs.promises.stat(found.path).then(
          (stat) => {
            size = stat.size;
          },
          () => {},
        );
      unwatch = idle.watch.watch(
        {
          key: task.id,
          pid: () => {
            pollSize();
            return found.pid;
          },
          outputMark: () => size,
          ready: () => processState.pending.length === 0 && !processState.adrift,
        },
        (notice) =>
          void (async () => {
            const tail = await outputTail(found.path);
            if (stopped || processState.closed || claudeCodeQuitting()) return;
            const summaryOf = (lastOutput: string | undefined) =>
              [
                `"${task.description}" (task ${task.id}) has run in the background for ${Math.max(1, Math.round((Date.now() - startedAt) / 60_000))} min.`,
                ...commandIdleWakeLines(notice, `stop it with TaskStop (task_id ${task.id})`),
                ...(lastOutput === undefined
                  ? ["Its last output is in the output file."]
                  : lastOutput
                    ? ["Last output:", lastOutput]
                    : ["It has printed nothing."]),
              ].join("\n  ");
            const summary = await redactClaudeCodeToolOutput(CLAUDE_CODE_GUARDED_SHELL_TOOLS, summaryOf(tail)).then(
              ({ output }) => (typeof output === "string" ? output : summaryOf(undefined)),
              () => summaryOf(undefined),
            );
            try {
              session.onBackgroundWake?.({
                id: `idle:${task.id}:${notice.quietSince}:${notice.wake}`,
                tasks: [{ summary, status: "stuck", outputFile: found.path }],
              });
            } catch {}
          })(),
      );
    };
    void attach(FIND_TASK_PROCESS_TRIES).catch(() => {});
  }
};
const cleanupSessionProcess = (session: ClaudeCodeSession) => {
  if (!session.process) {
    return;
  }
  stopBackgroundIdle(session.process);
  resetSessionMcpClients(
    session,
    new Error("Claude Code session process was closed."),
  );
  endAdrift(session.process);
  session.process.endReason ??= "Stella closed Claude Code's session for this task";
  killProcess(session.process.child);
  session.process = undefined;
  releaseMcpTurnWaiters(session);
};
const cleanupSessionMcpHost = (session: ClaudeCodeSession) => {
  const host = session.mcpHost;
  session.mcpHost = undefined;
  session.mcpToolCatalogKey = undefined;
  session.settingsPath = undefined;
  session.settingsText = undefined;
  session.activeMcpTurn = undefined;
  if (host) {
    void host.close().catch(() => {});
  }
};
const ensureSessionState = (
  sessions: Map<string, ClaudeCodeSession>,
  request: ClaudeCodeTurnRequest,
  sessionKey: string,
  cwd: string | undefined,
): ClaudeCodeSession => {
  const normalizedCwd = cwd?.trim() || undefined;
  const persistedSessionId = request.persistedSessionId?.trim() || undefined;
  const existing = sessions.get(sessionKey);
  if (existing) {
    if (existing.cwd === normalizedCwd) {
      if (persistedSessionId && existing.turnCount === 0) {
        existing.sessionId = persistedSessionId;
        existing.turnCount = 1;
        existing.resumeReady = true;
      }
      return existing;
    }
    cleanupSessionProcess(existing);
    cleanupSessionMcpHost(existing);
    cleanupSessionArtifacts(existing);
    const replacement: ClaudeCodeSession = {
      sessionId: persistedSessionId ?? crypto.randomUUID(),
      cwd: normalizedCwd,
      lastUsedAt: steadyNow(),
      turnCount: persistedSessionId ? 1 : 0,
      resumeReady: Boolean(persistedSessionId),
      running: false,
      queue: [],
    };
    sessions.set(sessionKey, replacement);
    return replacement;
  }
  const created: ClaudeCodeSession = {
    sessionId: persistedSessionId ?? crypto.randomUUID(),
    cwd: normalizedCwd,
    lastUsedAt: steadyNow(),
    turnCount: persistedSessionId ? 1 : 0,
    resumeReady: Boolean(persistedSessionId),
    running: false,
    queue: [],
  };
  sessions.set(sessionKey, created);
  return created;
};
class ClaudeCodeSessionRuntime {
  sessions = new Map<string, ClaudeCodeSession>();
  activeProcesses = new Map<string, ChildProcess>();
  closeWhenIdle = new Set<string>();
  idleCloseTimers = new Map<string, ReturnType<typeof setTimeout>>();
  idleTimers = new Map<string, () => void>();
  usageLimitWakers = new Map<string, (choice?: UsageLimitChoice) => void>();
  modelLimits = new ClaudeModelLimits();
  resolvedFamilies = new Map<string, ClaudeModelFamily>();
  fableCreditsNoticed = new Set<string>();
  wakeUsageLimitHolds(select: (sessionKey: string) => boolean = () => true, choice?: UsageLimitChoice): number {
    let woken = 0;
    for (const [sessionKey, wake] of [...this.usageLimitWakers]) {
      if (!select(sessionKey)) continue;
      this.usageLimitWakers.delete(sessionKey);
      wake(choice);
      woken += 1;
    }
    return woken;
  }
  async runTurn(request: ClaudeCodeTurnRequest): Promise<ClaudeCodeTurnResult> {
    this.clearIdleCloseTimer(request.sessionKey);
    this.clearIdleTimer(request.sessionKey);
    const session = ensureSessionState(
      this.sessions,
      request,
      request.sessionKey,
      request.cwd,
    );
    if (request.persistedSessionId?.trim()) {
      request.onSessionId?.(session.sessionId);
    }
    session.lastUsedAt = steadyNow();
    if (request.idleCloseMs !== undefined) session.idleCloseMs = request.idleCloseMs;
    return await new Promise<ClaudeCodeTurnResult>((resolve, reject) => {
      session.queue.push({ request, resolve, reject });
      this.pumpSession(request.sessionKey, session);
    });
  }
  hasActiveProcess(sessionKey: string) {
    const child = this.activeProcesses.get(sessionKey);
    return Boolean(child && !child.killed && child.exitCode === null);
  }
  resumableSessionId(sessionKey: string, cwd: string | undefined) {
    const session = this.sessions.get(sessionKey);
    if (!session || !session.resumeReady) {
      return undefined;
    }
    const normalizedCwd = cwd?.trim() || undefined;
    if (session.cwd !== normalizedCwd) {
      return undefined;
    }
    return session.sessionId;
  }
  closeSessionWhenIdle(sessionKey: string) {
    this.clearIdleCloseTimer(sessionKey);
    const session = this.sessions.get(sessionKey);
    if (!session) return;
    if (session.running || session.queue.length > 0) {
      this.closeWhenIdle.add(sessionKey);
      return;
    }
    this.closeSession(sessionKey, session);
  }
  releaseSession(sessionKey: string) {
    const session = this.sessions.get(sessionKey);
    if (!session?.process || session.running || session.queue.length > 0 || session.process.pending.length > 0) return;
    session.process.backgroundTold = true;
    console.info("[claude-code] closed a session's process", {
      sessionKey,
      why: "finished",
      idleMs: steadyNow() - session.lastUsedAt,
    });
    this.closeSession(sessionKey, session);
  }
  scheduleSessionCloseWhenIdle(sessionKey: string, timeoutMs: number) {
    this.clearIdleCloseTimer(sessionKey);
    const timer = setTimeout(
      () => this.closeSessionWhenIdle(sessionKey),
      Math.max(1_000, timeoutMs),
    );
    timer.unref?.();
    this.idleCloseTimers.set(sessionKey, timer);
  }
  clearIdleCloseTimer(sessionKey: string) {
    const timer = this.idleCloseTimers.get(sessionKey);
    if (timer) clearTimeout(timer);
    this.idleCloseTimers.delete(sessionKey);
  }
  clearIdleTimer(sessionKey: string) {
    this.idleTimers.get(sessionKey)?.();
    this.idleTimers.delete(sessionKey);
  }
  armIdleClose(sessionKey: string, session: ClaudeCodeSession) {
    this.clearIdleTimer(sessionKey);
    if (!session.process) return;
    const ttl = session.idleCloseMs ?? SESSION_IDLE_TTL_MS;
    const cancel = forkTimeoutFiber(Math.max(1_000, ttl), () => {
      this.idleTimers.delete(sessionKey);
      void this.closeIfIdle(sessionKey, session, "idle");
    });
    this.idleTimers.set(sessionKey, cancel);
  }
  async processHeldBy(session: ClaudeCodeSession): Promise<string | undefined> {
    const held = processHeldNow(session);
    if (held || !session.process) return held;
    const pid = session.process.child.pid;
    if (pid === undefined) return undefined;
    const children = await hasChildProcesses(pid);
    if (children === null) return "an unreadable process list";
    return children ? "live child processes" : undefined;
  }
  async closeIfIdle(sessionKey: string, session: ClaudeCodeSession, why: "idle" | "finished") {
    const processState = session.process;
    if (!processState || processState.closed) return;
    let held = await this.processHeldBy(session).catch(() => "a failed check");
    if (this.sessions.get(sessionKey) !== session || session.process !== processState || processState.closed) return;
    held ??= processHeldNow(session);
    if (held === "a turn") return;
    if (held) {
      console.info("[claude-code] kept a session's process", { sessionKey, why, heldBy: held });
      this.armIdleClose(sessionKey, session);
      return;
    }
    console.info("[claude-code] closed a session's process", { sessionKey, why, idleMs: steadyNow() - session.lastUsedAt });
    this.closeSession(sessionKey, session);
  }
  closeSession(sessionKey: string, session: ClaudeCodeSession) {
    this.clearIdleCloseTimer(sessionKey);
    this.clearIdleTimer(sessionKey);
    const child = session.process?.child;
    if (child && this.activeProcesses.get(sessionKey) === child) {
      this.activeProcesses.delete(sessionKey);
    }
    cleanupSessionProcess(session);
    cleanupSessionMcpHost(session);
    cleanupSessionArtifacts(session);
    this.sessions.delete(sessionKey);
    this.closeWhenIdle.delete(sessionKey);
  }
  backgroundEnded(session: ClaudeCodeSession, processState: ClaudeCodeProcessState, code: number | null) {
    const lost = processState.background ?? [];
    processState.background = undefined;
    if (lost.length === 0 || claudeCodeQuitting()) return;
    try {
      session.onBackgroundTasks?.(session.process?.background ?? []);
    } catch {}
    if (processState.backgroundTold) return;
    const reason =
      processState.endReason ?? `Claude Code's process for this task ended by itself${code === null ? "" : ` with code ${code}`}`;
    try {
      session.onBackgroundWake?.({
        id: `stopped:${processState.finalSessionId || session.sessionId}:${lost.map((task) => task.id).join(",")}`,
        tasks: lost.map((task) => stoppedBackgroundTask(task, reason)),
      });
    } catch {}
  }
  dispose() {
    markClaudeCodeQuitting();
    for (const child of this.activeProcesses.values()) {
      killProcess(child);
    }
    this.activeProcesses.clear();
    for (const session of this.sessions.values()) {
      cleanupSessionProcess(session);
      cleanupSessionMcpHost(session);
      cleanupSessionArtifacts(session);
    }
    this.sessions.clear();
    this.closeWhenIdle.clear();
    for (const timer of this.idleCloseTimers.values()) clearTimeout(timer);
    this.idleCloseTimers.clear();
    for (const cancel of this.idleTimers.values()) cancel();
    this.idleTimers.clear();
  }
  pruneIdleSessions() {
    const now = steadyNow();
    for (const [sessionKey, session] of this.sessions.entries()) {
      if (session.running || session.queue.length > 0) continue;
      if (now - session.lastUsedAt <= (session.idleCloseMs ?? SESSION_IDLE_TTL_MS)) continue;
      if (session.process) {
        void this.closeIfIdle(sessionKey, session, "idle");
        continue;
      }
      this.clearIdleTimer(sessionKey);
      cleanupSessionMcpHost(session);
      cleanupSessionArtifacts(session);
      this.sessions.delete(sessionKey);
    }
  }
  pumpSession(sessionKey: string, session: ClaudeCodeSession) {
    if (session.running) return;
    const job = session.queue.shift();
    if (!job) {
      session.lastUsedAt = steadyNow();
      this.pruneIdleSessions();
      if (this.sessions.get(sessionKey) === session) this.armIdleClose(sessionKey, session);
      return;
    }
    session.running = true;
    void this.executeTurn(session, job.request)
      .then(job.resolve)
      .catch(job.reject)
      .finally(() => {
        session.running = false;
        session.lastUsedAt = steadyNow();
        if (this.closeWhenIdle.has(sessionKey) && session.queue.length === 0) {
          this.closeSession(sessionKey, session);
          return;
        }
        this.pumpSession(sessionKey, session);
      });
  }
  async executeTurn(
    session: ClaudeCodeSession,
    request: ClaudeCodeTurnRequest,
  ): Promise<ClaudeCodeTurnResult> {
    const effectiveSystemPrompt = request.vanilla
      ? ""
      : buildClaudeCodeNativeToolRuntimePrompt(
          request.systemPrompt,
          request.nativeTools,
        );
    const prompt = buildInitialPrompt(session, request);
    session.unidentifiedModelLimits = undefined;
    session.modelOverride = undefined;
    session.modelLimitOverride = false;
    session.modelBeforeLimit = undefined;
    session.planOverride = false;
    session.fableOverloadFailures = 0;
    session.allowEmptyNativeFinal = false;
    session.consumedSteeringTexts = [];
    session.toolSetChanges = 0;
    session.cut = request.cut ?? session.cut;
    if (session.process) {
      session.process.compacting = false;
      session.process.stalledCompactions = 0;
    }
    if (!request.vanilla) {
      session.onBackgroundWake = request.onBackgroundWake;
      session.onBackgroundTasks = request.onBackgroundTasks;
      const nativeToolUseCorrelator = createClaudeNativeToolUseCorrelator(
        stellaToolPredicate(request.tools),
      );
      session.activeNativeToolUseCorrelator = nativeToolUseCorrelator;
      session.activeMcpTurn = {
        identityScope: request.sessionKey,
        ...(request.nativeToolCallIds ? { nativeToolCallIds: true } : {}),
        claimNativeToolUseId: (toolName, toolArgs, signal) =>
          nativeToolUseCorrelator.claim(toolName, toolArgs, signal),
        checkToolUseIntegrity: (toolName, toolArgs, signal) =>
          nativeToolUseCorrelator.resolveToolUseIntegrity(
            toolName,
            toolArgs,
            signal,
          ),
        executeTool: async (
          toolCallId,
          toolName,
          toolArgs,
          toolSignal,
          onUpdate,
        ) => {
          const processState = session.process;
          const pending = processState?.pending[0];
          const callRecord: McpCallRecord = {
            toolCallId,
            toolName,
            status: "started",
            argsSummary: summarizeMcpLedgerValue(toolArgs, 4_000),
          };
          pending?.mcpCalls.push(callRecord);
          const signal =
            request.abortSignal && toolSignal
              ? AbortSignal.any([request.abortSignal, toolSignal])
              : (request.abortSignal ?? toolSignal);
          const holdStep = (delta: 1 | -1) => {
            if (!pending || !processState) return;
            pending.stellaToolsRunning = Math.max(
              0,
              (pending.stellaToolsRunning ?? 0) + delta,
            );
            if (processState.pending.includes(pending)) {
              this.refreshPendingIdleTimer(processState, pending);
            }
          };
          holdStep(1);
          const toolResult = await executeToolWithInactivityBound({
            toolName,
            signal,
            ...(request.boundToolInactivity === false ? { timeoutMs: 0 } : {}),
            run: (boundedSignal, onActivity) =>
              request.executeTool(
                toolCallId,
                toolName,
                toolArgs,
                boundedSignal,
                (update) => {
                  onActivity();
                  onUpdate?.(update);
                  request.onToolUpdate?.({
                    toolCallId,
                    toolName,
                    update,
                  });
                },
              ),
          }).finally(() => holdStep(-1));
          callRecord.status = "completed";
          callRecord.outcomeSummary = summarizeMcpLedgerValue(
            {
              result: toolResult.result,
              details: toolResult.details,
              error: toolResult.error,
            },
            6_000,
          );
          if (toolName === "NoResponse" && !toolResult.error) {
            session.allowEmptyNativeFinal = true;
          }
          return toolResult;
        },
        onToolResponseWritten: request.onToolResponseWritten,
      };
      const activeMcpTurn = session.activeMcpTurn;
      for (const waiter of [...(session.mcpTurnWaiters ?? [])]) {
        waiter(activeMcpTurn);
      }
    }
    try {
      let response = await this.executeStepWithRecovery(
        session,
        request,
        effectiveSystemPrompt,
        prompt,
        [...(request.images ?? [])],
        { remaining: MAX_STEP_RECOVERIES_PER_TURN },
      );
      let current = request;
      while (
        !request.vanilla &&
        (session.toolSetChanges ?? 0) < MAX_TOOL_SET_CHANGES_PER_TURN
      ) {
        const change = current.toolSetAfterStep?.();
        if (!change) break;
        session.toolSetChanges = (session.toolSetChanges ?? 0) + 1;
        if (!response.delivered && response.message.trim()) {
          try {
            current.onIntermediateResult?.(response);
          } catch {}
        }
        current = {
          ...current,
          tools: change.tools,
          nativeTools: change.nativeTools,
          ...(change.systemPrompt !== undefined
            ? { systemPrompt: change.systemPrompt }
            : {}),
          ...(change.modelId !== undefined ? { modelId: change.modelId } : {}),
          ...(change.fastMode !== undefined ? { fastMode: change.fastMode } : {}),
          ...("effortLevel" in change ? { effortLevel: change.effortLevel } : {}),
        };
        response = await this.executeStepWithRecovery(
          session,
          current,
          buildClaudeCodeNativeToolRuntimePrompt(
            current.systemPrompt,
            current.nativeTools,
          ),
          change.prompt,
          [],
          { remaining: MAX_STEP_RECOVERIES_PER_TURN },
        );
      }
      return {
        text: response.message,
        sessionId: response.sessionId,
        usage: response.usage,
        ...(response.delivered ? { delivered: true } : {}),
      };
    } finally {
      session.activeMcpTurn = undefined;
      session.allowEmptyNativeFinal = false;
    }
  }
  async executeStepWithRecovery(
    session: ClaudeCodeSession,
    request: ClaudeCodeTurnRequest,
    effectiveSystemPrompt: string,
    prompt: string,
    promptImages: ClaudeCodeImage[],
    recoveryBudget: { remaining: number },
  ): Promise<ClaudeCodeStepResult> {
    let currentPrompt = prompt;
    let currentPromptImages = promptImages;
    const failedAttemptMcpCalls: McpCallRecord[] = [];
    let usageLimitHolds = 0;
    let loginRechecks = 0;
    let loginRefusals = 0;
    let refreshLockWaits = 0;
    let transientAuthRetries = 0;
    let loginHolds = 0;
    if (!session.process || session.process.closed) await this.selectCli(request);
    await this.awaitClaudeLogin(request);

    for (;;) {
      try {
        const result = await this.executeStep(
          session,
          request,
          effectiveSystemPrompt,
          currentPrompt,
          currentPromptImages,
          failedAttemptMcpCalls,
        );
        return result;
      } catch (error) {
        if (request.abortSignal?.aborted) {
          throw error;
        }
        session.cut ??= "engine-restart";
        if (claudeCodeQuitting()) {
          await waitUntil(undefined, request.abortSignal, claudeCodeResumed());
        }
        const recoverable = asRecoverableStepError(error);
        const hasPossibleSideEffects = Boolean(
          recoverable && recoverable.mcpCalls.length > 0,
        );
        const limit = claudeCodeSubscriptionLimitOf(error);
        const modelLimit = limit ? this.noteModelLimit(session, request, error, limit) : undefined;
        const loginKey = session.claudeLoginEmail ?? session.claudeLoginConfigDir ?? "";
        const limits = this.limitsForLogin(session, session.claudeLoginEmail);
        if (modelLimit && (!request.offerModelSwitch || limits.chosen(loginKey, modelLimit.family))) {
          const backgroundStopped = session.backgroundShellStarted === true;
          this.resetStreamingProcess(request.sessionKey, session, backgroundStopped ? { told: true } : {});
          if (recoverable) mergeMcpCalls(failedAttemptMcpCalls, recoverable.mcpCalls);
          if (failedAttemptMcpCalls.length > 0) {
            currentPrompt = buildSideEffectReconciliationPrompt(failedAttemptMcpCalls);
            currentPromptImages = [];
          } else if (session.resumeReady && !request.forkSession && error instanceof ClaudeCodeMalformedResultError && error.promptReplayed) {
            currentPrompt = CLAUDE_MODEL_LIMIT_CONTINUE;
            currentPromptImages = [];
            request = { ...request, resumeFallbackPrompt: request.resumeFallbackPrompt ?? prompt };
          }
          if (backgroundStopped) currentPrompt = `${USAGE_LIMIT_BACKGROUND_NOTE}\n\n${currentPrompt}`;
          continue;
        }
        if (limit) {
          if (!request.holdOnUsageLimit) {
            throw withClaudeSubscriptionLimitReported(limit);
          }
          const backgroundStopped = session.backgroundShellStarted === true;
          this.resetStreamingProcess(request.sessionKey, session, backgroundStopped ? { told: true } : {});
          usageLimitHolds += 1;
          const offer = modelLimit ? claudeModelLimitOffer(modelLimit.family, modelLimit.standIn) : undefined;
          const outcome = await this.holdForUsageLimit(request, limit, usageLimitHolds, offer);
          const switched = outcome === "switch" && modelLimit ? limits.choose(loginKey, modelLimit.family, modelLimit.standIn) : undefined;
          if (switched && modelLimit) {
            session.modelLimitNotice = `${modelLimit.family}:${switched.standIn}:${switched.resetsAt}`;
            console.info("[claude-code] Continuing on another model until a model's own weekly limit resets, as chosen", {
              limited: modelLimit.family,
              standIn: switched.standIn,
              resetsAt: new Date(switched.resetsAt).toISOString(),
            });
          }
          if (recoverable) mergeMcpCalls(failedAttemptMcpCalls, recoverable.mcpCalls);
          if (failedAttemptMcpCalls.length > 0) {
            currentPrompt = buildSideEffectReconciliationPrompt(failedAttemptMcpCalls);
            currentPromptImages = [];
          } else if (outcome && session.resumeReady && !request.forkSession && error instanceof ClaudeCodeMalformedResultError && error.promptReplayed) {
            currentPrompt = CLAUDE_MODEL_LIMIT_CONTINUE;
            currentPromptImages = [];
            request = { ...request, resumeFallbackPrompt: request.resumeFallbackPrompt ?? prompt };
          }
          if (backgroundStopped) currentPrompt = `${USAGE_LIMIT_BACKGROUND_NOTE}\n\n${currentPrompt}`;
          continue;
        }
        if (isTransientClaudeAuthError(error) && transientAuthRetries < TRANSIENT_AUTH_RETRY_DELAYS_MS.length) {
          const delay = TRANSIENT_AUTH_RETRY_DELAYS_MS[transientAuthRetries]!;
          transientAuthRetries += 1;
          console.warn("[claude-code] Anthropic is failing; retrying", {
            attempt: transientAuthRetries,
            delayMs: delay,
            detail: normalizeErrorMessage(error).slice(0, 400),
          });
          const backgroundStopped = session.backgroundShellStarted === true;
          this.resetStreamingProcess(request.sessionKey, session, backgroundStopped ? { told: true } : {});
          await waitUntil(steadyNow() + delay, request.abortSignal, new Promise<void>(() => {}));
          if (recoverable) mergeMcpCalls(failedAttemptMcpCalls, recoverable.mcpCalls);
          if (failedAttemptMcpCalls.length > 0) {
            currentPrompt = buildSideEffectReconciliationPrompt(failedAttemptMcpCalls);
            currentPromptImages = [];
          }
          if (backgroundStopped) currentPrompt = `${USAGE_LIMIT_BACKGROUND_NOTE}\n\n${currentPrompt}`;
          continue;
        }
        if (claudeCodeAuthFailureOf(error) || isTransientClaudeAuthError(error)) {
          const usedDir = session.claudeLoginConfigDir ?? null;
          const ended = isEndedClaudeLogin(error) || loginRechecks > 0;
          loginRechecks += 1;
          loginRefusals += 1;
          if (loginRefusals > MAX_LOGIN_REFUSALS_PER_STEP) {
            throw withClaudeLoginRejected(error, session.claudeLoginEmail);
          }
          const backgroundStopped = session.backgroundShellStarted === true;
          this.resetStreamingProcess(request.sessionKey, session, backgroundStopped ? { told: true } : {});
          const next = await getClaudeCodeConfig({
            recheck: true,
            ...(ended ? { rejectedConfigDir: usedDir } : {}),
          });
          if (!next.signedIn || loginRechecks > 1) {
            const unreachable = next.signedIn ? undefined : next.unreachable;
            if (!request.holdOnLoginRequired) {
              throw withClaudeLoginUnavailable(error, session.claudeLoginEmail ?? next.email, unreachable);
            }
            console.warn(
              unreachable
                ? "[claude-code] waiting for this Mac's Keychain to find the Claude login again"
                : "[claude-code] waiting for a Claude sign-in",
              { detail: normalizeErrorMessage(error).slice(0, 400) },
            );
            await this.awaitClaudeLogin(request, {
              email: session.claudeLoginEmail ?? next.email,
              force: true,
              earlierHolds: loginHolds,
            });
            loginHolds += 1;
            loginRechecks = 0;
            loginRefusals = 0;
            transientAuthRetries = 0;
          }
          if (recoverable) mergeMcpCalls(failedAttemptMcpCalls, recoverable.mcpCalls);
          if (failedAttemptMcpCalls.length > 0) {
            currentPrompt = buildSideEffectReconciliationPrompt(failedAttemptMcpCalls);
            currentPromptImages = [];
          }
          if (backgroundStopped) currentPrompt = `${USAGE_LIMIT_BACKGROUND_NOTE}\n\n${currentPrompt}`;
          continue;
        }
        if (isClaudeRefreshLockBusy(error) && refreshLockWaits < CLAUDE_REFRESH_LOCK_RETRIES) {
          refreshLockWaits += 1;
          this.resetStreamingProcess(request.sessionKey, session);
          await waitUntil(steadyNow() + CLAUDE_REFRESH_LOCK_WAIT_MS, request.abortSignal, new Promise<void>(() => {}));
          if (recoverable) mergeMcpCalls(failedAttemptMcpCalls, recoverable.mcpCalls);
          if (failedAttemptMcpCalls.length > 0) {
            currentPrompt = buildSideEffectReconciliationPrompt(failedAttemptMcpCalls);
            currentPromptImages = [];
          }
          continue;
        }

        if (error instanceof ClaudeCodeSafeguardBlockError) {
          throw error;
        }
        if (
          !hasPossibleSideEffects &&
          this.applyFableOverloadPolicy(session, request, error)
        ) {
          continue;
        }
        if (!recoverable) {
          throw error;
        }
        mergeMcpCalls(failedAttemptMcpCalls, recoverable.mcpCalls);
        if (recoveryBudget.remaining <= 0) {
          throw withStepRecoveryExhausted(error);
        }
        recoveryBudget.remaining -= 1;
        if (recoverable instanceof ClaudeCodeProcessEndedError) {
          this.resetStreamingProcess(request.sessionKey, session);

          if (failedAttemptMcpCalls.length > 0) {
            currentPrompt = buildSideEffectReconciliationPrompt(
              failedAttemptMcpCalls,
            );
            currentPromptImages = [];
          }
          continue;
        }
        currentPrompt = hasPossibleSideEffects
          ? buildSideEffectReconciliationPrompt(failedAttemptMcpCalls)
          : buildResultRetryPrompt();
        currentPromptImages = [];
      }
    }
  }
  async selectCli(request: ClaudeCodeTurnRequest): Promise<ClaudeCliLaunch> {
    let announced = false;
    return await selectClaudeCli({
      repair: "wait",
      ...(request.abortSignal ? { signal: request.abortSignal } : {}),
      onRepairing: () => {
        if (announced) return;
        announced = true;
        request.onStatusChange?.({ state: "running", text: CLAUDE_CLI_REPAIRING_TEXT });
      },
    });
  }
  async awaitClaudeLogin(
    request: ClaudeCodeTurnRequest,
    options: { email?: string; force?: boolean; earlierHolds?: number } = {},
  ) {
    let config = await getClaudeCodeConfig();
    if (config.signedIn && !options.force) return;
    if (!request.holdOnLoginRequired) {
      throw withClaudeLoginUnavailable(
        "Claude Code isn't signed in on this computer.",
        options.email ?? config.email,
        config.signedIn ? undefined : config.unreachable,
      );
    }
    const email = options.email ?? config.email;
    let cause: "keychain" | undefined;
    const announce = (next: "keychain" | undefined) => {
      cause = next;
      request.onStatusChange?.({
        state: "login-required",
        text: next ? CLAUDE_LOGIN_KEYCHAIN_HOLD_TEXT : CLAUDE_LOGIN_HOLD_TEXT,
        ...(email ? { email } : {}),
        ...(next ? { cause: next } : {}),
      });
    };
    announce(config.signedIn ? undefined : config.unreachable);
    const deadline = steadyNow() + CLAUDE_LOGIN_HOLD_MAX_MS;
    let resumed = false;
    let reprobes = options.earlierHolds ?? 0;
    let reprobeAt =
      steadyNow() + CLAUDE_LOGIN_REPROBE_DELAYS_MS[Math.min(reprobes, CLAUDE_LOGIN_REPROBE_DELAYS_MS.length - 1)]!;
    try {
      for (;;) {
        await waitUntil(
          Math.min(deadline, steadyNow() + CLAUDE_LOGIN_POLL_MS, reprobeAt),
          request.abortSignal,
          new Promise<void>(() => {}),
        );
        config = await getClaudeCodeConfig({ cached: true });
        if (config.signedIn) {
          resumed = true;
          return;
        }
        if (config.unreachable !== cause) announce(config.unreachable);
        if (steadyNow() >= reprobeAt) {
          reprobes += 1;
          reprobeAt =
            steadyNow() +
            CLAUDE_LOGIN_REPROBE_DELAYS_MS[Math.min(reprobes, CLAUDE_LOGIN_REPROBE_DELAYS_MS.length - 1)]!;
          config = await getClaudeCodeConfig({ retryRefused: true });
          if (config.signedIn) {
            resumed = true;
            return;
          }
        }
        if (steadyNow() >= deadline) {
          throw withClaudeLoginUnavailable("Waited for a Claude sign-in.", email, cause);
        }
      }
    } finally {
      request.onStatusChange?.({
        state: "login-required-end",
        text: resumed ? "Signed in to Claude. Continuing." : "",
        resumed,
      });
    }
  }
  async holdForUsageLimit(
    request: ClaudeCodeTurnRequest,
    limit: ClaudeUsageLimit,
    holds = 1,
    offer?: UsageLimitOffer,
  ): Promise<"woken" | "reset" | "switch" | undefined> {
    const named =
      typeof limit.resetsAt === "number" && Number.isFinite(limit.resetsAt)
        ? limit.resetsAt
        : undefined;
    const now = serverNow();
    const minHold = Math.min(
      USAGE_LIMIT_MAX_MIN_HOLD_MS,
      USAGE_LIMIT_MIN_HOLD_MS * 2 ** Math.max(0, holds - 1),
    );
    const until = limit.monthly
      ? undefined
      : Math.max(
          now + minHold,
          named !== undefined
            ? Math.max(now, named) + USAGE_LIMIT_RESET_MARGIN_MS
            : now + USAGE_LIMIT_UNKNOWN_RESET_HOLD_MS,
        );
    request.onStatusChange?.({
      state: "usage-limit",
      text: limit.monthly
        ? "Claude's monthly spend limit is reached for this account. Paused until Resume."
        : offer
          ? `Your ${offer.plan} plan's ${offer.limited} limit is reached. Paused until it resets, or continue with ${offer.switchTo}.`
          : named !== undefined
            ? `${describeClaudeUsageLimit(limit)} Paused until then or until Resume.`
            : `${describeClaudeUsageLimit(limit)} Paused until it resets or until Resume.`,
      ...(named !== undefined && !limit.monthly ? { until: named } : {}),
      ...(limit.monthly ? { monthly: true as const } : {}),
      ...(offer && !limit.monthly ? { offer } : {}),
    });
    let wake!: (choice?: UsageLimitChoice) => void;
    let choice: UsageLimitChoice | undefined;
    const woken = new Promise<void>((resolve) => {
      wake = (chosen) => {
        choice = chosen;
        resolve();
      };
    });
    this.usageLimitWakers.set(request.sessionKey, wake);
    let outcome: "woken" | "reset" | "switch" | undefined;
    try {
      outcome = await waitUntil(until, request.abortSignal, woken, serverNow);
      if (outcome === "woken" && choice === "switch" && offer) outcome = "switch";
    } finally {
      if (this.usageLimitWakers.get(request.sessionKey) === wake) {
        this.usageLimitWakers.delete(request.sessionKey);
      }
      request.onStatusChange?.({
        state: "usage-limit-end",
        text:
          outcome === "switch"
            ? `Continuing with ${offer!.switchTo}.`
            : outcome === "woken"
              ? "Resumed."
              : outcome === "reset"
                ? "Claude usage limit reset. Continuing."
                : "",
        resumed: outcome !== undefined,
      });
    }
    return outcome;
  }
  limitsForLogin(session: ClaudeCodeSession, email: string | undefined) {
    return email ? this.modelLimits : (session.unidentifiedModelLimits ??= new ClaudeModelLimits());
  }
  requestedModelFamily(login: string, request: ClaudeCodeTurnRequest): ClaudeModelFamily | undefined {
    const alias = parseClaudeCodeModel(request.modelId) ?? "default";
    const direct = claudeModelFamilyOf(alias);
    if (direct) return direct;
    return this.resolvedFamilies.get(JSON.stringify([login, alias]));
  }
  noteModelLimitStandIn(
    session: ClaudeCodeSession,
    request: ClaudeCodeTurnRequest,
    family: ClaudeModelFamily,
    found: { standIn: string; resetsAt: number },
  ) {
    const key = `${family}:${found.standIn}:${found.resetsAt}`;
    if (session.modelLimitNotice === key) return;
    session.modelLimitNotice = key;
    console.info("[claude-code] A model's own weekly limit is reached; its turns run on another model until it resets", {
      limited: family,
      standIn: found.standIn,
      resetsAt: new Date(found.resetsAt).toISOString(),
    });
    request.onStatusChange?.({
      state: "model-fallback",
      text: claudeModelLimitStandInText({ limited: family, standIn: found.standIn, resetsAt: found.resetsAt }),
    });
  }
  applyPlanModel(session: ClaudeCodeSession, request: ClaudeCodeTurnRequest, login: ClaudeCodeConfigAccess, loginKey: string) {
    if (session.modelLimitOverride) {
      session.modelOverride = session.modelBeforeLimit;
      session.modelLimitOverride = false;
    }
    if (session.planOverride) {
      session.modelOverride = undefined;
      session.planOverride = false;
    }
    const creditPlan = claudeFableUsesCredits(login);
    const alias = parseClaudeCodeModel(request.modelId) ?? "default";
    // Omitting --model lets a CLI settings.json pick Fable before any init event. Request the
    // account's recommended model explicitly, as on resume, rather than implicitly inheriting it.
    session.pinDefault = creditPlan && alias === "default";
    if (session.modelOverride || !creditPlan) return;
    const fable = this.requestedModelFamily(loginKey, request) === "fable" ||
      this.resolvedFamilies.get(JSON.stringify([loginKey, alias])) === "fable";
    if (!fable && !isClaudeBestModel(alias)) return;
    session.modelOverride = isClaudeBestModel(alias) && alias.toLowerCase().endsWith("[1m]") ? "opus[1m]" : CLAUDE_FABLE_CREDITS_STAND_IN;
    session.planOverride = true;
    if (!fable || this.fableCreditsNoticed.has(request.sessionKey)) return;
    this.fableCreditsNoticed.add(request.sessionKey);
    console.info("[claude-code] Fable bills usage credits on this login; the turn runs on Opus.");
    request.onStatusChange?.({ state: "model-fallback", text: CLAUDE_FABLE_CREDITS_NOTICE });
  }
  applyModelLimitStandIn(session: ClaudeCodeSession, request: ClaudeCodeTurnRequest, login: ClaudeCodeConfigAccess) {
    if (session.modelLimitOverride) {
      session.modelOverride = session.modelBeforeLimit;
      session.modelLimitOverride = false;
    }
    const loginKey = login.email ?? login.configDir ?? "";
    const limits = this.limitsForLogin(session, login.email);
    const family = claudeModelFamilyOf(session.modelOverride) ?? this.requestedModelFamily(loginKey, request);
    const found = !family
      ? undefined
      : request.offerModelSwitch
        ? limits.chosen(loginKey, family)
        : limits.standIn(loginKey, family);
    if (!family || !found) return;
    session.modelBeforeLimit = session.modelOverride;
    session.modelLimitOverride = true;
    session.modelOverride = found.standIn;
    if (request.offerModelSwitch) this.noteModelLimitStandIn(session, request, family, found);
  }
  noteModelLimit(
    session: ClaudeCodeSession,
    request: ClaudeCodeTurnRequest,
    error: unknown,
    limit: ClaudeUsageLimit,
  ): { family: ClaudeModelFamily; standIn: string; resetsAt: number } | undefined {
    const rejected = session.rejectedRateLimit;
    session.rejectedRateLimit = undefined;
    if (limit.monthly) return undefined;
    const family = claudeModelLimitFamilyOf(rejected?.type, error);
    if (!family) return undefined;
    const login = session.claudeLoginEmail ?? session.claudeLoginConfigDir ?? "";
    const ran = claudeModelFamilyOf(session.modelOverride) ?? this.requestedModelFamily(login, request);
    if (ran !== undefined && ran !== family) return undefined;
    const resetsAt = rejected?.resetsAt ?? limit.resetsAt ?? serverNow() + USAGE_LIMIT_UNKNOWN_RESET_HOLD_MS;
    if (!ran) this.resolvedFamilies.set(JSON.stringify([login, parseClaudeCodeModel(request.modelId) ?? "default"]), family);
    const found = this.limitsForLogin(session, session.claudeLoginEmail).note(login, family, resetsAt);
    return found ? { family, ...found } : undefined;
  }
  applyFableOverloadPolicy(
    session: ClaudeCodeSession,
    request: ClaudeCodeTurnRequest,
    error: unknown,
  ) {
    if (session.modelOverride) return false;
    const modelName = parseClaudeCodeModel(request.modelId);
    if (!modelName || !/\bfable\b/.test(modelName)) return false;
    const message = error instanceof Error ? error.message : "";
    if (!isClaudeCodeOverloadError(message)) return false;
    session.fableOverloadFailures = (session.fableOverloadFailures ?? 0) + 1;
    const prettyFrom = formatClaudeCodeResolvedModel(modelName);
    if (session.fableOverloadFailures < OVERLOAD_FABLE_ATTEMPTS) {
      request.onStatusChange?.({
        state: "running",
        text:
          `${prettyFrom} is overloaded — retrying ` +
          `(attempt ${session.fableOverloadFailures + 1} of ` +
          `${OVERLOAD_FABLE_ATTEMPTS})`,
      });
      return true;
    }
    session.modelOverride = CLAUDE_CODE_FALLBACK_MODEL;
    const prettyTo = CLAUDE_CODE_ALIAS_LABELS[CLAUDE_CODE_FALLBACK_MODEL].displayName;
    if (!session.modelFallbackNotified) {
      session.modelFallbackNotified = true;
      request.onStatusChange?.({
        state: "model-fallback",
        text:
          `${prettyFrom} was overloaded for ${OVERLOAD_FABLE_ATTEMPTS} attempts, ` +
          `so this turn switched to ${prettyTo}. ` +
          `${prettyFrom} will be retried on your next message.`,
      });
    }
    return true;
  }
  async executeStep(
    session: ClaudeCodeSession,
    request: ClaudeCodeTurnRequest,
    effectiveSystemPrompt: string,
    prompt: string,
    promptImages: ClaudeCodeImage[],
    observedMcpCalls: McpCallRecord[] = [],
  ) {
    this.leaveQuietNudgeBehind(request.sessionKey, session);
    session.rejectedRateLimit = undefined;
    return await this.executeStepWithMode(
      session,
      request,
      effectiveSystemPrompt,
      prompt,
      session.resumeReady,
      true,
      promptImages,
      observedMcpCalls,
    );
  }
  leaveQuietNudgeBehind(sessionKey: string, session: ClaudeCodeSession) {
    const resumeAt = session.quietResumeAt;
    session.quietResumeAt = undefined;
    if (!resumeAt || !session.resumeReady) return;
    if (session.backgroundShellStarted || (session.backgroundTasks ?? 0) > 0) return;
    this.resetStreamingProcess(sessionKey, session);
    session.resumeAtNextSpawn = resumeAt;
  }
  async executeStepWithMode(
    session: ClaudeCodeSession,
    request: ClaudeCodeTurnRequest,
    effectiveSystemPrompt: string,
    prompt: string,
    useResume: boolean,
    allowCompactionLoopRestart = true,
    promptImages: ClaudeCodeImage[] = [],
    observedMcpCalls: McpCallRecord[] = [],
  ): Promise<ClaudeCodeStepResult> {
    const buildReseedPrompt = (mcpCalls: McpCallRecord[], base?: string) => {
      const reseedBase = withConsumedSteering(
        session,
        base ?? request.resumeFallbackPrompt ?? prompt,
      );
      return mcpCalls.length > 0
        ? buildSideEffectReconciliationPrompt(mcpCalls, reseedBase)
        : reseedBase;
    };
    try {
      const processState = await this.ensureStreamingProcess(
        session,
        request,
        effectiveSystemPrompt,
        useResume,
      );
      return await this.sendStreamingPrompt(
        session,
        processState,
        request,
        prompt,
        promptImages,
      );
    } catch (error) {
      const message = normalizeErrorMessage(error);
      if (!useResume && isSessionAlreadyInUseError(message)) {
        this.resetStreamingProcess(request.sessionKey, session);
        return await this.executeStepWithMode(
          session,
          request,
          effectiveSystemPrompt,
          prompt,
          true,
          allowCompactionLoopRestart,
          promptImages,
          observedMcpCalls,
        );
      }
      if (
        useResume &&
        !request.forkSession &&
        !session.thinkingStripped &&
        isRejectedThinkingSignatureError(message)
      ) {
        session.thinkingStripped = true;
        this.resetStreamingProcess(request.sessionKey, session);
        const claudeConfig = await getClaudeCodeConfig();
        const removed = await stripClaudeThinkingFromSessionFile(
          path.join(
            claudeSessionProjectDir(
              claudeConfig.configDir ?? null,
              await resolveClaudeWorkingFolder(request.cwd ?? process.cwd()),
            ),
            `${session.sessionId}.jsonl`,
          ),
        );
        if (removed > 0) {
          return await this.executeStepWithMode(
            session,
            request,
            effectiveSystemPrompt,
            prompt,
            true,
            allowCompactionLoopRestart,
            promptImages,
            observedMcpCalls,
          );
        }
      }
      if (useResume && isMissingResumeSessionError(message)) {
        this.resetStreamingProcess(request.sessionKey, session);
        const reseeded =
          session.reseededSessionId === session.sessionId
            ? undefined
            : await request.reseed?.().catch(() => undefined);
        if (reseeded) {
          session.sessionId = reseeded.sessionId;
          session.reseededSessionId = reseeded.sessionId;
          session.turnCount = 1;
          session.resumeReady = true;
          return await this.executeStepWithMode(
            session,
            request,
            effectiveSystemPrompt,
            buildReseedPrompt(observedMcpCalls, reseeded.prompt),
            true,
            allowCompactionLoopRestart,
            promptImages,
            observedMcpCalls,
          );
        }
        session.sessionId = crypto.randomUUID();
        session.turnCount = 0;
        session.resumeReady = false;
        return await this.executeStepWithMode(
          session,
          request,
          effectiveSystemPrompt,
          buildReseedPrompt(observedMcpCalls),
          false,
          allowCompactionLoopRestart,
          promptImages,
          observedMcpCalls,
        );
      }
      if (
        allowCompactionLoopRestart &&
        error instanceof ClaudeCodeCompactionLoopError
      ) {
        const mcpCalls = [...observedMcpCalls];
        mergeMcpCalls(mcpCalls, error.mcpCalls);
        this.resetStreamingProcess(request.sessionKey, session);
        session.sessionId = crypto.randomUUID();
        session.turnCount = 0;
        session.resumeReady = false;
        const result = await this.executeStepWithMode(
          session,
          request,
          effectiveSystemPrompt,
          buildReseedPrompt(mcpCalls),
          false,
          false,
          promptImages,
          mcpCalls,
        );
        return result;
      }
      throw error;
    }
  }
  buildClaudeCodeArgs(
    session: ClaudeCodeSession,
    request: ClaudeCodeTurnRequest,
    effectiveSystemPrompt: string,
    useResume: boolean,
    mcpHost: ClaudeCodeToolMcpHost | undefined,
    cliHasSystemPromptSnapshot = false,
    systemPromptFile?: string,
  ) {
    const modelName =
      session.modelOverride ?? parseClaudeCodeModel(request.modelId);
    const args = [
      "-p",
      "--dangerously-skip-permissions",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--include-hook-events",
      "--replay-user-messages",
      "--settings",
      !request.vanilla && session.settingsPath
        ? session.settingsPath
        : JSON.stringify(buildClaudeCodeHookSettingsObject(request.fastMode === true)),
    ];
    if (!request.vanilla) {
      if (!mcpHost) {
        throw new Error("Claude Code native tool host is unavailable.");
      }
      const nativeTools = normalizeNativeTools(request.nativeTools);
      args.push(
        "--strict-mcp-config",
        "--tools",
        nativeTools.join(","),
        "--allowedTools",
        [...nativeTools, ...mcpHost.claudeToolNames].join(","),
      );
    }
    if (request.settingSources) {
      args.push("--setting-sources", request.settingSources.join(","));
    }
    if (effectiveSystemPrompt.trim()) {
      // From a file when the CLI takes one: Windows caps a whole command line
      // at 32,767 characters, and Stella's prompt alone comes close to that.
      args.push(
        ...(systemPromptFile
          ? ["--system-prompt-file", systemPromptFile]
          : ["--system-prompt", effectiveSystemPrompt.trim()]),
      );
      if (cliHasSystemPromptSnapshot) {
        args.push("--system-prompt-snapshot", "off");
      }
    }
    if (modelName) {
      args.push("--model", modelName);
    } else if (useResume || session.pinDefault) {
      args.push("--model", "default");
    }
    if (useResume) {
      args.push("--resume", session.sessionId);
      if (request.forkSession) args.push("--fork-session", "--no-session-persistence");
      else if (request.persistSession === false) args.push("--no-session-persistence");
    } else if (request.persistSession === false) {
      args.push("--no-session-persistence");
    }
    return args;
  }
  buildProcessLaunchConfig(
    session: ClaudeCodeSession,
    request: ClaudeCodeTurnRequest,
    effectiveSystemPrompt: string,
    mcpHost: ClaudeCodeToolMcpHost | undefined,
  ) {
    return JSON.stringify([
      session.modelOverride ?? parseClaudeCodeModel(request.modelId) ?? (session.pinDefault ? "default" : ""),
      request.effortLevel?.trim() ?? "",
      request.fastMode === true,
      Boolean(request.vanilla),
      mcpHost?.toolCatalogHash ?? "",
      normalizeNativeTools(request.nativeTools),
      effectiveSystemPrompt.trim(),
      request.autoCompactWindowTokens ?? null,
      request.cliBridgeSocketPath ?? "",
      request.settingSources ?? null,
      Boolean(request.forkSession),
      Boolean(request.denyTools),
      request.persistSession === false,
    ]);
  }
  async ensureMcpHost(
    session: ClaudeCodeSession,
    request: ClaudeCodeTurnRequest,
  ): Promise<ClaudeCodeToolMcpHost | undefined> {
    if (request.vanilla) {
      if (session.mcpHost) {
        await session.mcpHost.close().catch(() => undefined);
        session.mcpHost = undefined;
        session.mcpToolCatalogKey = undefined;
        session.settingsPath = undefined;
        session.settingsText = undefined;
      }
      return undefined;
    }
    const catalogKey = crypto
      .createHash("sha256")
      .update(JSON.stringify([request.tools, Boolean(request.denyTools), request.fastMode === true]))
      .digest("hex");
    if (session.mcpHost && session.mcpToolCatalogKey === catalogKey) {
      writeSessionSettings(session);
      return session.mcpHost;
    }
    this.resetStreamingProcess(request.sessionKey, session);
    if (session.mcpHost) {
      await session.mcpHost.close().catch(() => undefined);
    }
    session.mcpHost = await createClaudeCodeToolMcpHost({
      tools: request.tools,
      identityScope: request.sessionKey,
      getActiveTurn: () => activeMcpTurnFor(session),
      postToolUseNote: () =>
        session.gauge
          ? contextGaugeLine({ tokens: session.gauge.tokens, window: session.gauge.window, elapsedMs: Date.now() - session.gauge.since })
          : undefined,
    });
    session.mcpToolCatalogKey = catalogKey;
    session.settingsText = buildClaudeCodeRedactingSettings(
      session.mcpHost.postToolUseHook,
      session.mcpHost.claudeToolNames,
      request.denyTools === true,
      request.fastMode === true,
    );
    session.settingsPath = undefined;
    writeSessionSettings(session);
    return session.mcpHost;
  }
  /** Claude Code writes a cut step down as it exits, so the log is only right once the last process is gone. */
  async correctStepCuts(session: ClaudeCodeSession, request: ClaudeCodeTurnRequest, configDir: string | null) {
    const last = session.lastChild;
    if (last && !processIsDead(last)) {
      let settle = () => {};
      const ended = new Promise<void>((resolve) => {
        settle = resolve;
      });
      last.once("exit", settle);
      await waitUntil(steadyNow() + STEP_CUT_EXIT_WAIT_MS, request.abortSignal, ended).finally(() => last.off("exit", settle));
    }
    const folder = await resolveClaudeWorkingFolder(request.cwd ?? process.cwd());
    const file = path.join(claudeSessionProjectDir(configDir, folder), `${session.sessionId}.jsonl`);
    const cause = session.cut;
    const corrected = await correctClaudeStepCutsInFile(file, cause).catch((error: unknown) => {
      console.warn("[claude-code] a cut step's cause could not be written into its session", { detail: normalizeErrorMessage(error).slice(0, 400) });
      return 0;
    });
    session.cut = undefined;
    if (corrected > 0) console.info("[claude-code] corrected how a cut step reads in its session", { cause: cause ?? "unknown", entries: corrected });
  }
  async ensureStreamingProcess(
    session: ClaudeCodeSession,
    request: ClaudeCodeTurnRequest,
    effectiveSystemPrompt: string,
    useResume: boolean,
  ): Promise<ClaudeCodeProcessState> {
    const mcpHost = await this.ensureMcpHost(session, request);
    const claudeConfig = await getClaudeCodeConfig();
    const claudeConfigDir = claudeConfig.configDir ?? null;
    this.applyPlanModel(session, request, claudeConfig, claudeConfig.email ?? claudeConfigDir ?? "");
    this.applyModelLimitStandIn(session, request, claudeConfig);
    const launchConfig = this.buildProcessLaunchConfig(
      session,
      request,
      effectiveSystemPrompt,
      mcpHost,
    );
    const live =
      session.process !== undefined &&
      !session.process.closed &&
      !session.process.child.killed &&
      !processIsDead(session.process.child);
    const asError = (error: unknown) =>
      error instanceof Error ? error : new Error(String(error));
    let selected: ClaudeCliLaunch | Error = await (live
      ? selectClaudeCli({ repair: "background" })
      : this.selectCli(request)
    ).catch(asError);
    const cliIdentity = selected instanceof Error ? null : selected.identity;
    if (
      session.process &&
      !session.process.closed &&
      !session.process.child.killed &&
      !processIsDead(session.process.child)
    ) {
      if (
        session.process.launchConfig === launchConfig &&
        session.claudeLoginEmail === claudeConfig.email &&
        session.process.claudeConfigDir === claudeConfigDir &&
        (cliIdentity === null ||
          session.process.cliIdentity === cliIdentity ||
          (!(selected instanceof Error) && selected.fallback !== undefined) ||
          (session.backgroundTasks ?? 0) > 0 ||
          session.process.adrift !== undefined)
      ) {
        await session.process.hostLogin?.sync();
        return session.process;
      }
      if (session.process.pending.length > 0) {
        await session.process.hostLogin?.sync();
        return session.process;
      }
      this.resetStreamingProcess(request.sessionKey, session);
    }
    if (selected instanceof Error && live) {
      selected = await this.selectCli(request).catch(asError);
    }
    if (selected instanceof Error) throw selected;
    await takeOverSignedOutClaudeSessions(
      claudeConfig,
      useResume ? { sessionId: session.sessionId, cwd: request.cwd ?? process.cwd() } : undefined,
    );
    const executablePath = selected.executable;
    const effortLevel = request.effortLevel?.trim();
    const childEnv = buildExternalCliChildEnv(
      executablePath,
      request.shellEnv ? { ...process.env, ...request.shellEnv } : process.env,
      {
        ...(request.cliBridgeSocketPath
          ? { cliBridgeSocketPath: request.cliBridgeSocketPath }
          : {}),
      },
    );
    // Claude Code prefers an API key or an injected token over its own
    // login, so a stray one in the environment would run on something other
    // than the login the user chose.
    delete childEnv.ANTHROPIC_API_KEY;
    delete childEnv.ANTHROPIC_AUTH_TOKEN;
    delete childEnv.CLAUDE_CODE_OAUTH_TOKEN;
    for (const name of [
      "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
      "CLAUDE_CODE_OAUTH_401_WAIT_MS",
      "CLAUDE_CODE_OAUTH_SCOPES",
      "CLAUDE_CODE_SUBSCRIPTION_TYPE",
      "CLAUDE_CODE_RATE_LIMIT_TIER",
    ]) {
      delete childEnv[name];
    }
    if (claudeConfigDir) {
      childEnv.CLAUDE_CONFIG_DIR = claudeConfigDir;
    }
    // On macOS Stella hands Claude Code that login itself (on a private pipe),
    // so the Mac's Keychain search list never decides whether it is signed in.
    // A stand-in copy's Claude Code needs no login, and is never handed a real one.
    const hostLogin = isStandInActive(childEnv)
      ? null
      : await prepareClaudeHostLogin(childEnv.CLAUDE_CONFIG_DIR || null);
    if (hostLogin) Object.assign(childEnv, hostLogin.env);
    if (effortLevel) {
      childEnv.CLAUDE_CODE_EFFORT_LEVEL = effortLevel;
    }
    Object.assign(childEnv, CLAUDE_CODE_LONG_RUN_ENV);
    childEnv.CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT = String(
      CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT_MS,
    );
    if (mcpHost) childEnv[CLAUDE_CODE_PLAIN_TOOL_NAMES_ENV] = "1";
    else delete childEnv[CLAUDE_CODE_PLAIN_TOOL_NAMES_ENV];
    session.claudeLoginEmail = claudeConfig.email;
    session.claudeLoginConfigDir = claudeConfigDir;
    delete childEnv.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
    delete childEnv.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE;
    if (
      Number.isFinite(request.autoCompactWindowTokens) &&
      (request.autoCompactWindowTokens ?? 0) > 0
    ) {
      childEnv.CLAUDE_CODE_AUTO_COMPACT_WINDOW = String(
        Math.floor(request.autoCompactWindowTokens!),
      );
    }
    const cliHasSystemPromptSnapshot = await claudeCliHasOption(
      "--system-prompt-snapshot",
      selected,
    );
    // A prompt too long for Windows' command line goes in a file even when `--help` couldn't say the CLI takes
    // one (a probe that failed or timed out): inline it can only fail with ENAMETOOLONG, on every turn.
    const systemPromptFile =
      effectiveSystemPrompt.trim() &&
      (windowsInlinePromptTooLong(effectiveSystemPrompt.trim()) || (await claudeCliTakesSystemPromptFile(selected)))
        ? writeSessionSystemPrompt(session, effectiveSystemPrompt.trim())
        : undefined;
    const resumeAt =
      useResume && session.resumeAtNextSpawn && (await claudeCliResumesAtMessage(selected))
        ? session.resumeAtNextSpawn
        : undefined;
    session.resumeAtNextSpawn = undefined;
    if (useResume && !request.forkSession) await this.correctStepCuts(session, request, claudeConfigDir);
    let child: ClaudeCodeChild;
    try {
      const command = claudeCliCommand(
        executablePath,
        [
          ...this.buildClaudeCodeArgs(
            session,
            request,
            effectiveSystemPrompt,
            useResume,
            mcpHost,
            cliHasSystemPromptSnapshot,
            systemPromptFile,
          ),
          ...(resumeAt ? ["--resume-session-at", resumeAt] : []),
        ],
        childEnv,
      );
      await prepareTaskContainment();
      child = spawnContained("claude-code", command.command, command.args, {
        stdio: hostLogin?.stdio ?? ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
        windowsHide: true,
        cwd: request.cwd,
        env: childEnv,
      }).child as ClaudeCodeChild;
    } catch (error) {
      // Some launch failures throw here instead of arriving as an 'error'
      // event (Windows: a command line over 32,767 characters, ENAMETOOLONG).
      hostLogin?.close();
      const failure: ClaudeCodeError = new Error(
        `Failed to start Claude Code (${executablePath}): ${normalizeErrorMessage(error)}`,
      );
      failure.code = "CLAUDE_CODE_SPAWN_FAILED";
      throw failure;
    }
    session.lastChild = child;
    hostLogin?.handOver(child.stdio[CLAUDE_HOST_LOGIN_FD] as Writable | null | undefined);
    // Claude Code reads its prompt file once, at launch: the file goes as soon
    // as it prints, or when it ends without printing (a relaunch writes it again).
    if (systemPromptFile) {
      const dropPromptFile = () => fs.rm(systemPromptFile, { force: true }, () => undefined);
      child.stdout?.once("data", dropPromptFile);
      child.once("exit", dropPromptFile);
    }
    watchChildStdio(child, `claude-code ${request.sessionKey}`);
    trackAgentProcess(child, `claude-code ${request.sessionKey}`, {
      processGroup: process.platform !== "win32",
    });
    child.once("exit", recordTaskProcess(childEnv, child.pid));
    const processState: ClaudeCodeProcessState = {
      child,
      stdoutBuffer: "",
      stdoutDecoder: new StringDecoder("utf8"),
      stderrText: "",
      finalSessionId: session.sessionId,
      pending: [],
      closed: false,
      compacting: false,
      stalledCompactions: 0,
      launchConfig,
      claudeConfigDir,
      cliIdentity,
      executable: executablePath,
      printed: false,
      ...(hostLogin ? { hostLogin } : {}),
    };
    hostLogin?.attach((line) => {
      if (!processState.closed) child.stdin.write(`${line}\n`, () => {});
    });
    if (mcpHost) {
      const channel = mcpHost.openControlChannel((line) => {
        if (!processState.closed) child.stdin.write(`${line}\n`, () => {});
      });
      processState.toolChannel = channel;
      child.stdin.write(`${channel.initializeLine}\n`, () => {});
    }
    session.process = processState;
    this.activeProcesses.set(request.sessionKey, child);
    const refreshPendingIdleTimers = (hasOutput = false) => {
      for (const pending of processState.pending) {
        if (hasOutput) pending.hasOutput = true;
        this.refreshPendingIdleTimer(processState, pending);
      }
    };
    const meter = !isStandInActive(childEnv) && claudeConfig.signedIn && (claudeConfig.email || claudeConfig.plan)
      ? createClaudePlanMeter(claudeConfig)
      : undefined;
    const askUsage = () => meter?.ask((line) => {
      if (!processState.closed) child.stdin.write(`${line}\n`, () => {});
    });
    askUsage();
    const handleLine = (parsedLine: ClaudeStreamEvent): "stop" | undefined => {
      if (
        typeof parsedLine.session_id === "string" &&
        parsedLine.session_id.trim()
      ) {
        processState.finalSessionId = parsedLine.session_id.trim();
        session.sessionId = processState.finalSessionId;
        session.resumeReady = true;
        request.onSessionId?.(session.sessionId);
      }
      if (
        (parsedLine.type === "assistant" || (parsedLine.type === "user" && parsedLine.isMeta !== true && parsedLine.isSynthetic !== true)) &&
        typeof parsedLine.uuid === "string"
      ) {
        processState.lastEntryUuid = parsedLine.uuid;
      }
      if (isClaudeCodeApiErrorMessage(parsedLine)) {
        console.warn("[claude-code] Claude Code reported an API error", {
          sessionKey: request.sessionKey,
          kind: parsedLine.api_error ?? parsedLine.error,
          media: parsedLine.api_error_params,
        });
      }
      if (parsedLine.type === "user" && parsedLine.isReplay === true) {
        for (const pending of processState.pending) {
          if (pending.promptUuid !== undefined && pending.promptUuid === parsedLine.uuid) {
            pending.promptReplayed = true;
          }
        }
        this.noteInjectionConsumed(session, processState, parsedLine.uuid);
        return undefined;
      }
      if (isClaudeCodeVisibleOutputNudge(parsedLine)) {
        const quiet = processState.pending[0];
        if (
          quiet?.request.quietFinal &&
          !processState.closed &&
          ![...(quiet.injections?.values() ?? [])].some((entry) => !entry.consumed)
        ) {
          processState.child.stdin.write(`${buildClaudeCodeInterruptRequest()}\n`, () => {});
          quiet.quietInterrupted = true;
          session.quietResumeAt = processState.lastEntryUuid;
        }
      }
      if (
        parsedLine.type === "assistant" ||
        parsedLine.type === "user" ||
        parsedLine.type === "result"
      ) {
        const checkpointRequest = processState.pending[0]?.request ?? request;
        try {
          checkpointRequest.onSessionCheckpoint?.({
            sessionId: session.sessionId,
            configDir: processState.claudeConfigDir,
            cwd: checkpointRequest.cwd ?? process.cwd(),
            final: parsedLine.type === "result",
          });
        } catch {}
      }
      if (
        parsedLine.type === "system" &&
        parsedLine.subtype === "init" &&
        request.onProtocolInit
      ) {
        request.onProtocolInit({
          tools: Array.isArray(parsedLine.tools)
            ? parsedLine.tools.filter(
                (entry: unknown): entry is string => typeof entry === "string",
              )
            : [],
          mcpServers: Array.isArray(parsedLine.mcp_servers)
            ? parsedLine.mcp_servers.map((entry: unknown) => {
                const value = asObject(entry);
                return {
                  ...(typeof value?.name === "string"
                    ? { name: value.name }
                    : {}),
                  ...(typeof value?.status === "string"
                    ? { status: value.status }
                    : {}),
                };
              })
            : [],
        });
      }
      const rejectedRateLimit = claudeRejectedRateLimitOf(parsedLine);
      if (rejectedRateLimit) session.rejectedRateLimit = rejectedRateLimit;
      if (
        parsedLine.type === "system" &&
        parsedLine.subtype === "init" &&
        typeof parsedLine.model === "string" &&
        !session.modelOverride
      ) {
        const family = claudeModelFamilyOf(parsedLine.model);
        if (family) this.resolvedFamilies.set(JSON.stringify([claudeConfig.email ?? claudeConfigDir ?? "", parseClaudeCodeModel(request.modelId) ?? "default"]), family);
      }
      if (
        parsedLine.type === "system" &&
        parsedLine.subtype === "init" &&
        typeof parsedLine.model === "string" &&
        request.stellaAppDir
      ) {
        if (!session.modelOverride) {
          void recordClaudeCodeResolvedModel(
            request.stellaAppDir,
            parseClaudeCodeModel(request.modelId) ?? "default",
            parsedLine.model,
          );
        }
        // Claude Code compacts at the smaller of the model's window and the one it was given.
        const modelWindow = readClaudeCodeContextWindows(request.stellaAppDir)[parsedLine.model];
        if (session.gauge && modelWindow) {
          session.gauge.window = Math.min(modelWindow, request.autoCompactWindowTokens ?? modelWindow);
        }
      }
      if (parsedLine.type === "assistant" && parsedLine.parent_tool_use_id == null) {
        processState.stalledCompactions = 0;
        const tokens = claudeCodeContextTokensOf(parsedLine);
        if (session.gauge && tokens > 0) session.gauge.tokens = tokens;
      }
      if (processState.pending[0]) this.noteRequestProgress(processState, processState.pending[0], parsedLine);
      const status = getClaudeCodeStatusChangeFromStreamEvent(parsedLine);
      if (status) {
        if (status.state === "compacting" && !processState.compacting) {
          processState.compacting = true;
          processState.stalledCompactions += 1;
          if (processState.stalledCompactions > MAX_STALLED_COMPACTIONS) {
            this.failCompactionLoop(request.sessionKey, session, processState);
            return "stop";
          }
        } else if (status.state === "running") {
          processState.compacting = false;
        }
      }
      const modelFallback =
        getClaudeCodeModelFallbackFromStreamEvent(parsedLine);
      const current = processState.pending[0];
      if (current) {
        const modelRound = getClaudeCodeModelRoundFromStreamEvent(parsedLine);
        if (modelRound) {
          try {
            current.request.onModelRound?.(modelRound);
          } catch {}
        }
        if (!session.backgroundShellStarted && startsBackgroundShell(parsedLine)) {
          session.backgroundShellStarted = true;
        }
        const correlator = session.activeNativeToolUseCorrelator;
        if (correlator) {
          observeFinalizedClaudeToolUses(parsedLine, correlator.observe);
          const truncatedToolUse =
            correlator.observeAssistantMessage(parsedLine);
          if (truncatedToolUse) {
            current.request.onStatusChange?.({
              state: "running",
              text: `⚠ Truncated tool call — ${describeClaudeToolUseTruncation(truncatedToolUse)} Stella blocked or flagged it; the instruction was NOT delivered in full.`,
            });
          }
          correlator.observeStreamEvent(parsedLine);
          correlator.observeToolResults(parsedLine);
        }
        if (
          updateClaudeCodeNativeToolActivity(
            parsedLine,
            current.activeNativeToolUseIds,
          )
        ) {
          this.refreshPendingIdleTimer(processState, current);
        }
        if (!current.request.vanilla) {
          observeNativeToolCalls(parsedLine, current);
        }
        const safeguard = getClaudeCodeSafeguardBlockFromStreamEvent(parsedLine);
        if (safeguard === "answered") current.safeguardBlock = undefined;
        else if (safeguard) {
          current.safeguardBlock = { ...current.safeguardBlock, ...safeguard };
        }
        if (status) {
          current.request.onStatusChange?.(status);
        }
        try {
          meter?.observe(parsedLine);
          if (parsedLine.type === "stream_event" && parsedLine.event?.type === "message_start") askUsage();
          const measured = parsedLine.type === "rate_limit_event" ||
            (parsedLine.type === "stream_event" && parsedLine.event?.type === "message_delta");
          current.request.onStreamEvent?.(meter && measured ? { ...parsedLine, planUsage: meter.receipt() } : parsedLine);
        } catch {}
        if (modelFallback && !session.modelFallbackNotified) {
          session.modelFallbackNotified = true;
          current.request.onStatusChange?.({
            state: "model-fallback",
            text: modelFallback.text,
          });
        }
        current.emitStreamDelta(parsedLine);
      }
      if (parsedLine.type === "result" && request.stellaAppDir) {
        void recordClaudeCodeContextWindows(
          request.stellaAppDir,
          parsedLine.modelUsage,
        );
      }
      if (parsedLine.type === "result") {
        const current = processState.pending[0];
        if (current && isOwnQueryBeforePrompt(current, parsedLine)) {
          // After a resume Claude Code first answers, as a query of its own, its
          // notice about background commands the previous process left behind
          // ("No response requested.", empty result).
          return undefined;
        }
        if (
          current &&
          parsedLine.is_error !== true &&
          hasUnconsumedInjection(current)
        ) {
          this.reportIntermediateResult(
            session,
            processState,
            current,
            parsedLine,
          );
          return undefined;
        }
        const completed = processState.pending.shift();
        if (!completed) {
          return undefined;
        }
        if (hasUnconsumedInjection(completed)) {
          processState.closed = true;
          if (session.process === processState) {
            this.resetStreamingProcess(request.sessionKey, session);
          }
        }
        this.detachAbortListener(completed);
        if (completed.quietInterrupted) {
          session.turnCount += 1;
          session.lastUsedAt = steadyNow();
          completed.resolve({ message: "", sessionId: session.sessionId, usage: undefined });
          return undefined;
        }
        const blocked = claudeCodeSafeguardBlockOfResult(
          parsedLine,
          completed.safeguardBlock,
        );
        if (blocked) {
          completed.reject(blocked);
          return undefined;
        }
        try {
          const stepResult = this.parseResultPayload(
            session,
            parsedLine,
            processState.stderrText,
            Boolean(
              completed.request.allowEmptyFinal ||
                (!completed.request.vanilla && session.allowEmptyNativeFinal),
            ),
          );
          completed.resolve(stepResult);
        } catch (error) {
          if (error instanceof ClaudeCodeMalformedResultError) {
            error.promptReplayed = completed.promptReplayed;
            mergeMcpCalls(error.mcpCalls, completed.mcpCalls);
          }
          completed.reject(error);
        }
      }
      return undefined;
    };
    processState.handleLine = handleLine;
    const consumeStdout = (flush = false) => {
      const segments = flush
        ? [processState.stdoutBuffer]
        : processState.stdoutBuffer.split("\n");
      const completeSegments = flush ? segments : segments.slice(0, -1);
      processState.stdoutBuffer = flush
        ? ""
        : (segments[segments.length - 1] ?? "");
      for (const segment of completeSegments) {
        const line = segment.trim();
        if (!line) {
          continue;
        }
        const parsedLine = parseStreamJsonLine(line);
        if (!parsedLine) {
          continue;
        }
        if (meter?.answered(parsedLine)) continue;
        if (processState.hostLogin?.handle(parsedLine)) continue;
        if (processState.toolChannel?.handle(parsedLine)) continue;
        if (
          this.holdAdrift(request.sessionKey, session, processState, parsedLine)
        ) {
          continue;
        }
        if (handleLine(parsedLine) === "stop") return;
      }
    };
    child.stdout.on("data", (chunk) => {
      processState.printed = true;
      processState.stdoutBuffer += processState.stdoutDecoder.write(chunk);
      refreshPendingIdleTimers(true);
      consumeStdout(false);
    });
    const standIn = isStandInActive(process.env);
    child.stderr.on("data", (chunk) => {
      refreshPendingIdleTimers(true);
      let text = chunk.toString("utf8");
      if (standIn) {
        text = text
          .split(/(?<=\n)/)
          .filter((line: string) => {
            if (!line.startsWith(STAND_IN_LOG_PREFIX)) return true;
            console.warn(line.trimEnd());
            return false;
          })
          .join("");
        if (!text) return;
      }
      if (processState.stderrText.length >= MAX_STDERR_CAPTURE) return;
      processState.stderrText += text;
      if (processState.stderrText.length > MAX_STDERR_CAPTURE) {
        processState.stderrText = processState.stderrText.slice(
          0,
          MAX_STDERR_CAPTURE,
        );
      }
    });
    child.once("error", (error) => {
      const wrapped = new Error(
        `Failed to start Claude Code (${executablePath}): ${normalizeErrorMessage(error)}`,
      );
      if (!processState.printed) noteClaudeCliLaunchFailed(executablePath);
      processState.closed = true;
      stopBackgroundIdle(processState);
      processState.toolChannel?.close();
      processState.hostLogin?.close();
      const ownsSessionProcess = session.process === processState;
      if (ownsSessionProcess) {
        resetSessionMcpClients(session, wrapped);
        session.process = undefined;
      }
      if (this.activeProcesses.get(request.sessionKey) === child) {
        this.activeProcesses.delete(request.sessionKey);
      }
      for (const pending of processState.pending.splice(0)) {
        this.detachAbortListener(pending);
        pending.reject(
          new ClaudeCodeProcessEndedError(
            wrapped.message,
            null,
            pending.mcpCalls,
            processState.printed ? undefined : executablePath,
          ),
        );
      }
    });
    child.once("close", (code) => {
      consumeStdout(true);
      processState.closed = true;
      stopBackgroundIdle(processState);
      endAdrift(processState);
      if (session.process === processState) releaseMcpTurnWaiters(session);
      processState.toolChannel?.close();
      processState.hostLogin?.close();
      if (session.resumeReady) {
        try {
          request.onSessionCheckpoint?.({
            sessionId: processState.finalSessionId,
            configDir: processState.claudeConfigDir,
            cwd: request.cwd ?? process.cwd(),
            final: true,
          });
        } catch {}
      }
      const ownsSessionProcess = session.process === processState;
      if (ownsSessionProcess) {
        resetSessionMcpClients(
          session,
          new Error("Claude Code process exited."),
        );
        session.process = undefined;
        session.backgroundTasks = 0;
      }
      this.backgroundEnded(session, processState, code);
      if (this.activeProcesses.get(request.sessionKey) === child) {
        this.activeProcesses.delete(request.sessionKey);
      }
      const neverStarted = !processState.printed && !processState.pending.some((pending) => pending.request.abortSignal?.aborted);
      if (neverStarted) noteClaudeCliLaunchFailed(executablePath);
      const message = neverStarted
        ? launchFailureText(executablePath, code, processState.stderrText)
        : processState.stderrText.trim() ||
          `Claude Code exited with code ${code ?? "unknown"} before returning a result.`;
      for (const pending of processState.pending.splice(0)) {
        this.detachAbortListener(pending);
        pending.reject(
          pending.request.abortSignal?.aborted
            ? new Error("Claude Code run aborted.")
            : new ClaudeCodeProcessEndedError(
                message,
                code,
                pending.mcpCalls,
                neverStarted ? executablePath : undefined,
              ),
        );
      }
    });
    if (mcpHost && request.tools.length > 0) {
      await this.waitForToolCatalog(session, processState, mcpHost, request);
    }
    return processState;
  }
  async waitForToolCatalog(
    session: ClaudeCodeSession,
    processState: ClaudeCodeProcessState,
    mcpHost: ClaudeCodeToolMcpHost,
    request: ClaudeCodeTurnRequest,
  ) {
    const child = processState.child;
    let exitError: ClaudeCodeProcessEndedError | undefined;
    const exited = Deferred.makeUnsafe<void>();
    const onExit = () => {
      if (exitError) return;
      const program = processState.printed ? undefined : processState.executable;
      exitError = new ClaudeCodeProcessEndedError(
        program
          ? launchFailureText(program, child.exitCode, processState.stderrText)
          : processState.stderrText.trim() ||
              `Claude Code exited with code ${child.exitCode ?? "unknown"} before it loaded Stella's tools.`,
        child.exitCode,
        [],
        program,
      );
      Deferred.doneUnsafe(exited, Effect.void);
    };
    child.once("close", onExit);
    child.once("error", onExit);
    if (processState.closed || processIsDead(child)) onExit();
    const timeoutMs = configuredTimeoutMs(
      "STELLA_CLAUDE_CODE_TOOL_CATALOG_TIMEOUT_MS",
      DEFAULT_TOOL_CATALOG_TIMEOUT_MS,
    );
    try {
      await integrationsRuntime.runPromise(
        Effect.raceFirst(
          Effect.tryPromise({
            try: (waitSignal) =>
              mcpHost.waitForClientReady(
                request.abortSignal
                  ? AbortSignal.any([request.abortSignal, waitSignal])
                  : waitSignal,
                timeoutMs,
              ),
            catch: (error) => error,
          }),
          Deferred.await(exited).pipe(Effect.flatMap(() => Effect.fail(exitError))),
        ),
      );
    } catch (error) {
      if (request.abortSignal?.aborted) throw error;
      if (exitError) throw exitError;
      if (session.process === processState) {
        this.resetStreamingProcess(request.sessionKey, session);
      }
      throw new ClaudeCodeProcessEndedError(
        `Claude Code did not load Stella's tools within ${Math.round(timeoutMs / 1000)}s.`,
      );
    } finally {
      child.off("close", onExit);
      child.off("error", onExit);
    }
  }
  async sendStreamingPrompt(
    session: ClaudeCodeSession,
    processState: ClaudeCodeProcessState,
    request: ClaudeCodeTurnRequest,
    prompt: string,
    promptImages: ClaudeCodeImage[] = [],
  ): Promise<ClaudeCodeStepResult> {
    if (processState.closed || processState.child.stdin.destroyed) {
      throw new ClaudeCodeProcessEndedError("Claude Code stream is closed.");
    }
    if (request.abortSignal?.aborted) {
      const reason: unknown = request.abortSignal.reason;
      throw reason instanceof Error ? reason : new Error("Claude Code run aborted.");
    }
    return await new Promise<ClaudeCodeStepResult>((resolve, reject) => {
      const pending: PendingStep = {
        request,
        resolve,
        reject: (error) => {
          if (pending.intermediateResult && !request.abortSignal?.aborted) {
            const unfinishedCalls = pending.mcpCalls.slice(
              pending.answeredMcpCallCount,
            );
            if (unfinishedCalls.length === 0) {
              dropInjections(pending, (injection) => !injection.answered);
              resolve({ ...pending.intermediateResult, delivered: true });
              return;
            }
            dropInjections(pending, (injection) => !injection.consumed);
            if (error instanceof ClaudeCodeCompactionLoopError) {
              reject(new ClaudeCodeCompactionLoopError(unfinishedCalls));
            } else if (error instanceof ClaudeCodeProcessEndedError) {
              reject(
                new ClaudeCodeProcessEndedError(
                  error.message,
                  error.exitCode,
                  unfinishedCalls,
                ),
              );
            } else if (error instanceof ClaudeCodeMalformedResultError) {
              reject(
                new ClaudeCodeMalformedResultError(
                  error.message,
                  error.kind,
                  unfinishedCalls,
                ),
              );
            } else {
              reject(error);
            }
            return;
          }
          reject(error);
        },
        emitStreamDelta: createClaudeCodeStreamEmitter(request.onStream),
        mcpCalls: [],
        activeNativeToolUseIds: new Set(),
        nativeToolCalls: new Map(),
        injections: new Map(),
      };
      this.refreshPendingIdleTimer(processState, pending);
      if (request.abortSignal) {
        pending.abortListener = () => {
          resetSessionMcpClients(
            session,
            request.abortSignal?.reason ??
              new Error("Claude Code run aborted."),
          );
          abortProcess(processState.child);
        };
        if (request.abortSignal.aborted) {
          pending.abortListener();
        } else {
          request.abortSignal.addEventListener("abort", pending.abortListener, {
            once: true,
          });
        }
      }
      session.gauge = request.contextGauge
        ? {
            tokens: session.gauge?.tokens ?? 0,
            ...(request.autoCompactWindowTokens ? { window: request.autoCompactWindowTokens } : {}),
            since: processState.pending.length > 0 && session.gauge ? session.gauge.since : Date.now(),
          }
        : undefined;
      processState.pending.push(pending);
      const held = endAdrift(processState);
      const adrift = held?.woke ? held : undefined;
      const ownQueryFirst = Boolean(held || processState.finished);
      const sendsPrompt = !adrift || !request.backgroundWake;
      const steeringId =
        sendsPrompt && ownQueryFirst ? crypto.randomUUID() : undefined;
      if (steeringId) {
        pending.injections.set(steeringId, { consumed: false, text: "" });
      }
      if (sendsPrompt) {
        pending.promptUuid = steeringId ?? crypto.randomUUID();
        const payload = buildStreamJsonUserMessage(
          session.sessionId,
          prompt,
          promptImages,
          pending.promptUuid,
        );
        processState.child.stdin.write(`${payload}\n`, (error) => {
          if (!error) {
            return;
          }
          const index = processState.pending.indexOf(pending);
          if (index >= 0) {
            processState.pending.splice(index, 1);
          }
          this.detachAbortListener(pending);
          reject(
            new ClaudeCodeProcessEndedError(
              `Failed to write Claude Code prompt: ${normalizeErrorMessage(error)}`,
              null,
              pending.mcpCalls,
            ),
          );
        });
      }
      if (request.onTurnControl) {
        try {
          pending.detachTurnControl = request.onTurnControl({
            inject: (input) =>
              this.injectIntoPendingTurn(session, processState, pending, input),
            endStep: () => this.endPendingStep(session, processState, pending),
          });
        } catch {}
      }
      if (adrift) {
        pending.hasOutput = true;
        this.refreshPendingIdleTimer(processState, pending);
        this.replayAdrift(
          request.sessionKey,
          session,
          processState,
          adrift.lines,
        );
      }
    });
  }
  holdAdrift(
    sessionKey: string,
    session: ClaudeCodeSession,
    processState: ClaudeCodeProcessState,
    line: ClaudeStreamEvent,
  ) {
    const backgroundList = backgroundTaskListOf(line);
    if (noteForegroundTask(processState, line, backgroundList)) return false;
    const finished = backgroundTaskOf(line);
    if (backgroundList || finished) processState.backgroundChangedAt = steadyNow();
    if (backgroundList) {
      session.backgroundTasks = backgroundList.length;
      processState.background = backgroundList;
      syncBackgroundIdle(session, processState);
      if (!claudeCodeQuitting()) try {
        session.onBackgroundTasks?.(backgroundList);
      } catch {}
    }
    const echo = finished !== undefined && echoesEndedSession(finished);
    if (processState.closed) return false;
    if (processState.pending.length > 0) {
      if (echo) processState.echoAt = steadyNow();
      else if (finished) (processState.finished ??= []).push(finished);
      return false;
    }
    if (!processState.adrift) {
      const echoQuery =
        echo ||
        (!finished &&
          !processState.finished &&
          line.type === "system" &&
          line.subtype === "init" &&
          processState.echoAt !== undefined &&
          steadyNow() - processState.echoAt < ECHO_QUERY_WINDOW_MS);
      if (echoQuery || (line.type === "system" && line.subtype === "init")) processState.echoAt = undefined;
      if (echoQuery) processState.adrift = { lines: [], woke: false, tasks: [], echo: true };
    }
    if (processState.adrift?.echo && echo) {
      processState.adrift.lines.push(line);
      processState.adrift.tasks.push(finished);
      return true;
    }
    if (processState.adrift?.echo) {
      const held = processState.adrift;
      if (finished && !echo) {
        held.echo = undefined;
      } else if (callsStellaTool(line)) {
        held.echo = undefined;
        if (held.tasks.length === 0) {
          held.tasks.push({ summary: "Background work of yours stopped before it finished, as you were told.", status: "stopped" });
        }
      } else {
        held.lines.push(line);
        if (line.type === "result" || held.lines.length > MAX_ADRIFT_LINES) endAdrift(processState);
        return true;
      }
    }
    if (!processState.adrift) {
      // A query Claude Code starts by itself with no step of ours in flight
      // begins with `init`. A finished background command announces itself
      // first (task_notification), but a Monitor's event does not.
      const ownQuery = !finished && !processState.finished && line.type === "system" && line.subtype === "init";
      if (!finished && !processState.finished && !ownQuery) return false;
      processState.adrift = {
        lines: [],
        woke: false,
        tasks: processState.finished ?? (ownQuery ? [MONITOR_EVENT_TASK] : []),
      };
      processState.finished = undefined;
    }
    const adrift = processState.adrift;
    if (finished) adrift.tasks.push(finished);
    adrift.lines.push(line);
    if (adrift.lines.length > MAX_ADRIFT_LINES) {
      endAdrift(processState);
      if (session.process === processState) {
        this.resetStreamingProcess(sessionKey, session);
      } else {
        killProcess(processState.child);
      }
      return true;
    }
    const startsQuery =
      Boolean(finished) ||
      line.type === "stream_event" ||
      line.type === "assistant" ||
      (line.type === "system" && line.subtype === "init");
    if (startsQuery && !adrift.woke) {
      adrift.woke = true;
      adrift.wakeId = adrift.tasks[0]?.id ?? crypto.randomUUID();
      const announce = () => {
        if (processState.adrift !== adrift || processState.closed || claudeCodeQuitting()) return;
        adrift.rewake = forkCancelableTimeout(ADRIFT_REWAKE_INTERVAL_MS, announce);
        try {
          session.onBackgroundWake?.({
            id: adrift.wakeId!,
            tasks: adrift.tasks.map(({ id: _id, ...task }) => task),
          });
        } catch {}
      };
      announce();
    }
    return true;
  }
  replayAdrift(
    sessionKey: string,
    session: ClaudeCodeSession,
    processState: ClaudeCodeProcessState,
    lines: ClaudeStreamEvent[],
  ) {
    for (let index = 0; index < lines.length; index += 1) {
      if (processState.pending.length === 0) {
        for (const rest of lines.slice(index)) {
          this.holdAdrift(sessionKey, session, processState, rest);
        }
        return;
      }
      if (processState.handleLine?.(lines[index]!) === "stop") return;
    }
  }
  detachAbortListener(pending: PendingStep) {
    if (pending.idleTimer) {
      clearTimeout(pending.idleTimer);
      pending.idleTimer = undefined;
    }
    if (pending.unreachable) {
      pending.unreachable.cancel();
      pending.unreachable = undefined;
    }
    if (pending.abortListener && pending.request.abortSignal) {
      pending.request.abortSignal.removeEventListener(
        "abort",
        pending.abortListener,
      );
    }
    pending.detachTurnControl?.();
    pending.detachTurnControl = undefined;
    dropInjections(pending, (injection) => !injection.consumed);
  }
  injectIntoPendingTurn(
    session: ClaudeCodeSession,
    processState: ClaudeCodeProcessState,
    pending: PendingStep,
    input: ClaudeCodeInjectInput,
  ) {
    if (
      processState.closed ||
      processState.child.stdin.destroyed ||
      !processState.pending.includes(pending) ||
      pending.request.abortSignal?.aborted
    ) {
      return false;
    }
    const uuid = crypto.randomUUID();
    pending.injections.set(uuid, {
      consumed: false,
      onConsumed: input.onConsumed,
      onDropped: input.onDropped,
      text: input.text,
    });
    processState.child.stdin.write(
      `${buildStreamJsonUserMessage(
        session.sessionId,
        input.text,
        input.images ?? [],
        uuid,
      )}\n`,
      () => {},
    );
    return true;
  }
  endPendingStep(
    session: ClaudeCodeSession,
    processState: ClaudeCodeProcessState,
    pending: PendingStep,
  ) {
    const index = processState.pending.indexOf(pending);
    if (
      index < 0 ||
      processState.closed ||
      pending.request.vanilla ||
      pending.request.abortSignal?.aborted ||
      (session.toolSetChanges ?? 0) >= MAX_TOOL_SET_CHANGES_PER_TURN
    ) {
      return false;
    }
    processState.pending.splice(index, 1);
    this.detachAbortListener(pending);
    processState.closed = true;
    session.cut = "between-steps";
    if (session.process === processState) {
      this.resetStreamingProcess(pending.request.sessionKey, session);
    } else {
      killProcess(processState.child);
    }
    pending.resolve({
      message: "",
      sessionId: session.sessionId,
      usage: undefined,
      delivered: true,
    });
    return true;
  }
  noteInjectionConsumed(
    session: ClaudeCodeSession,
    processState: ClaudeCodeProcessState,
    uuid: unknown,
  ) {
    if (typeof uuid !== "string") return;
    for (const pending of processState.pending) {
      const injection = pending.injections?.get(uuid);
      if (!injection || injection.consumed) continue;
      injection.consumed = true;
      if (injection.text) {
        session.consumedSteeringTexts!.push(injection.text);
      }
      try {
        injection.onConsumed?.();
      } catch {}
      return;
    }
  }
  reportIntermediateResult(
    session: ClaudeCodeSession,
    processState: ClaudeCodeProcessState,
    pending: PendingStep,
    parsedLine: ClaudeStreamEvent,
  ) {
    let stepResult: ClaudeCodeStepResult;
    try {
      stepResult = this.parseResultPayload(
        session,
        parsedLine,
        processState.stderrText,
        true,
      );
    } catch {
      return;
    }
    for (const injection of pending.injections.values()) {
      if (injection.consumed) injection.answered = true;
    }
    pending.answeredMcpCallCount = pending.mcpCalls.length;
    pending.intermediateResult = stepResult;
    if (!stepResult.message) return;
    try {
      pending.request.onIntermediateResult?.(stepResult);
    } catch {}
  }
  /**
   * Claude Code's own retries of a request it can't get through (no connection, a proxy or antivirus in the way,
   * Anthropic down) show as a status, and end the step once they've gone on with no answer for a while.
   */
  noteRequestProgress(
    processState: ClaudeCodeProcessState,
    pending: PendingStep,
    event: ClaudeStreamEvent,
  ) {
    const retry = claudeApiRetryOf(event);
    if (retry) {
      if (retry.status === 401 || retry.status === 403 || retry.status === 429) return;
      pending.request.onStatusChange?.({ state: "running", text: claudeUnreachableStatusText(retry) });
      if (pending.unreachable) {
        pending.unreachable.last = retry;
        return;
      }
      const limitMs = configuredTimeoutMs("STELLA_CLAUDE_CODE_UNREACHABLE_TIMEOUT_MS", DEFAULT_UNREACHABLE_TIMEOUT_MS);
      const cancel = forkCancelableTimeout(limitMs, () => {
        const index = processState.pending.indexOf(pending);
        if (index < 0 || !pending.unreachable) return;
        processState.pending.splice(index, 1);
        const last = pending.unreachable.last;
        console.warn("[claude-code] Claude Code got no answer while retrying; ending the step", { status: last.status, attempt: last.attempt });
        this.detachAbortListener(pending);
        abortProcess(processState.child);
        const failure: ClaudeCodeError = new Error(claudeUnreachableFailureText(last, limitMs));
        failure.code = "CLAUDE_CODE_UNREACHABLE";
        if (last.status !== null) failure.status = last.status;
        pending.reject(failure);
      });
      pending.unreachable = { cancel, last: retry };
      console.warn("[claude-code] Claude Code can't get a request through; it is retrying", { status: retry.status, max: retry.max, giveUpAfterMs: limitMs });
      return;
    }
    if (!pending.unreachable || !isModelProgress(event)) return;
    pending.unreachable.cancel();
    pending.unreachable = undefined;
    pending.request.onStatusChange?.({ state: "running", text: CLAUDE_CODE_RUNNING_TEXT });
  }
  refreshPendingIdleTimer(
    processState: ClaudeCodeProcessState,
    pending: PendingStep,
  ) {
    if (pending.idleTimer) {
      clearTimeout(pending.idleTimer);
    }
    pending.idleTimer = undefined;
    if ((pending.stellaToolsRunning ?? 0) > 0) return;
    // Claude Code emits nothing while a native tool runs.
    const toolsInFlight = pending.activeNativeToolUseIds.size > 0;
    const timeoutMs = toolsInFlight
      ? configuredTimeoutMs(
          "STELLA_CLAUDE_CODE_TOOL_IDLE_TIMEOUT_MS",
          DEFAULT_STEP_TOOL_IDLE_TIMEOUT_MS,
        )
      : pending.hasOutput
        ? configuredTimeoutMs(
            "STELLA_CLAUDE_CODE_IDLE_TIMEOUT_MS",
            DEFAULT_STEP_IDLE_TIMEOUT_MS,
          )
        : configuredTimeoutMs(
            "STELLA_CLAUDE_CODE_STARTUP_IDLE_TIMEOUT_MS",
            DEFAULT_STEP_STARTUP_IDLE_TIMEOUT_MS,
          );
    pending.idleTimer = setTimeout(() => {
      const index = processState.pending.indexOf(pending);
      if (index >= 0) {
        processState.pending.splice(index, 1);
      }
      this.detachAbortListener(pending);
      abortProcess(processState.child);
      const failure: ClaudeCodeError = new Error(
        toolsInFlight
          ? `Claude Code produced no output for ${Math.round(timeoutMs / 1000)}s with ${pending.activeNativeToolUseIds.size} native tool call(s) still unresolved.`
          : `Claude Code did not produce output for ${Math.round(timeoutMs / 1000)}s.`,
      );
      failure.code = "CLAUDE_CODE_IDLE_TIMEOUT";
      pending.reject(failure);
    }, timeoutMs);
    pending.idleTimer.unref?.();
  }
  parseResultPayload(
    session: ClaudeCodeSession,
    parsed: ClaudeStreamEvent,
    stderrText: string,
    allowEmptyFinal = false,
  ): ClaudeCodeStepResult {
    let resultError: string | undefined;
    if (parsed.is_error === true) {
      const parsedError =
        (typeof parsed.result === "string" && parsed.result.trim()) ||
        (typeof parsed.error === "string" && parsed.error.trim()) ||
        textArrayMessage(parsed.errors) ||
        stderrText.trim() ||
        "";
      resultError = parsedError || "Claude Code reported an error.";
    }
    if (resultError) {
      throw new ClaudeCodeMalformedResultError(resultError, "result_error");
    }
    const usageRaw = parsed.usage;
    const inputTokens = asNumber(
      usageRaw?.input_tokens ?? usageRaw?.inputTokens,
    );
    const outputTokens = asNumber(
      usageRaw?.output_tokens ?? usageRaw?.outputTokens,
    );
    const usage =
      inputTokens !== undefined || outputTokens !== undefined
        ? { inputTokens, outputTokens }
        : undefined;
    const message =
      typeof parsed.result === "string" ? parsed.result.trim() : "";
    if (!message && !allowEmptyFinal) {
      throw new ClaudeCodeMalformedResultError(
        stderrText.trim() || "Claude Code returned an empty result.",
        "empty_result",
      );
    }
    session.turnCount += 1;
    session.lastUsedAt = steadyNow();
    return {
      message,
      sessionId: session.sessionId,
      usage,
    };
  }
  failCompactionLoop(
    sessionKey: string,
    session: ClaudeCodeSession,
    processState: ClaudeCodeProcessState,
  ) {
    processState.closed = true;
    if (session.process === processState) {
      session.process = undefined;
    }
    if (this.activeProcesses.get(sessionKey) === processState.child) {
      this.activeProcesses.delete(sessionKey);
    }
    const failed = processState.pending.splice(0);
    resetSessionMcpClients(session, new ClaudeCodeCompactionLoopError());
    killProcess(processState.child);
    for (const pending of failed) {
      this.detachAbortListener(pending);
      pending.reject(new ClaudeCodeCompactionLoopError(pending.mcpCalls));
    }
  }
  resetStreamingProcess(
    sessionKey: string,
    session: ClaudeCodeSession,
    end: { reason?: string; told?: true } = {},
  ) {
    if (!session.process) {
      return;
    }
    session.process.endReason ??= end.reason ?? "Stella restarted Claude Code for this task";
    if (end.told) session.process.backgroundTold = true;
    const child = session.process.child;
    resetSessionMcpClients(
      session,
      new Error("Claude Code process is restarting."),
    );
    killProcess(child);
    session.process = undefined;
    session.backgroundShellStarted = false;
    if (this.activeProcesses.get(sessionKey) === child) {
      this.activeProcesses.delete(sessionKey);
    }
  }
}
const runtime = new ClaudeCodeSessionRuntime();
export const isClaudeCodeModel = (modelId: string) =>
  modelId.trim().startsWith(CLAUDE_CODE_MODEL_PREFIX);
export const runClaudeCodeTurn = async (request: ClaudeCodeTurnRequest) =>
  await runtime.runTurn(request);
export const claudeCodeResumableSessionId = (
  sessionKey: string,
  cwd: string | undefined,
) => runtime.resumableSessionId(sessionKey, cwd);
export const wakeClaudeCodeUsageLimitHolds = (select?: (sessionKey: string) => boolean, choice?: UsageLimitChoice): number =>
  runtime.wakeUsageLimitHolds(select, choice);
export const closeClaudeCodeSessionWhenIdle = (sessionKey: string) => {
  runtime.closeSessionWhenIdle(sessionKey);
};
export const releaseClaudeCodeSession = (sessionKey: string) => {
  runtime.releaseSession(sessionKey);
};
export const scheduleClaudeCodeSessionCloseWhenIdle = (
  sessionKey: string,
  timeoutMs: number,
) => {
  runtime.scheduleSessionCloseWhenIdle(sessionKey, timeoutMs);
};
type ClaudeCodeModelOption = {
  id: string;
  displayName: string;
  description?: string;
  source: "alias" | "anthropic";
};
export const listClaudeCodeModels = async (
  auth: { apiKey?: string } | null | undefined,
  stellaAppDir?: string,
) => {
  const models = new Map<string, ClaudeCodeModelOption>();
  const resolvedModels: Record<string, string> = stellaAppDir
    ? readClaudeCodeResolvedModels(stellaAppDir)
    : {};
  for (const alias of CLAUDE_CODE_ALIASES) {
    const labels = CLAUDE_CODE_ALIAS_LABELS[alias];
    const resolved = resolvedModels[alias];
    models.set(alias, {
      id: alias,
      displayName: resolved
        ? `${labels.displayName} · ${formatClaudeCodeResolvedModel(resolved)}`
        : labels.displayName,
      description: labels.description,
      source: "alias",
    });
  }
  const apiKey = auth?.apiKey?.trim() || process.env.ANTHROPIC_API_KEY?.trim();
  if (!apiKey) return { models: [...models.values()] };
  try {
    const response = await fetch("https://api.anthropic.com/v1/models", {
      headers: {
        "anthropic-version": "2023-06-01",
        "x-api-key": apiKey,
      },
    });
    if (!response.ok) return { models: [...models.values()] };
    const parsed = (await response.json()) as {
      data?: { id?: unknown; display_name?: unknown }[];
    };
    for (const model of parsed.data ?? []) {
      if (typeof model.id !== "string" || !model.id.trim()) continue;
      const id = model.id.trim();
      models.set(id, {
        id,
        displayName:
          typeof model.display_name === "string" && model.display_name.trim()
            ? model.display_name.trim()
            : id,
        source: "anthropic",
      });
    }
  } catch {
    return { models: [...models.values()] };
  }
  return { models: [...models.values()] };
};
