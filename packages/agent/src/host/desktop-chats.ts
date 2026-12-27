import { messageForSyncedHistory } from "@stella/contracts/inline-views";
import { serverNow, steadyNow } from "@stella/contracts/server-clock";
import { CONVERSATION_GONE_RECHECK_MS, isConversationGone } from "@stella/contracts/conversation-gone";
import { backoff } from "@stella/contracts/backoff";
import { BackendRequestError } from "@stella/contracts/backend/client";
import {
  applyUsageLimitCard,
  dropStaleUsageLimitPauses,
  emptyUsageLimitPauses,
  summarizeUsageLimitPauses,
  supportsClaudeFastMode,
  USAGE_LIMIT_PAUSE_STALE_MS,
  USAGE_LIMIT_RESUMED_TITLE,
  type ClaudeUsageLimitCard,
  type UsageLimitChoice,
  type UsageLimitOffer,
  type UsageLimitPauses,
} from "@stella/contracts/claude-usage-limit";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { Database } from "bun:sqlite";
import path from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage, Message, ModelThinkingLevel, TextContent } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { AgentDoc, ConversationBusy, defineDoc, InboxDoc, LiveDoc, type Agent, ProviderDoc, type CommitPublication, type Conversation, type ConversationId, type ConversationWindow, type Cursor, type EntryId, type EntryRecord, type Harness, type ModelRef, type Submission, type SubmissionRecord, type TaskId, type UserInput } from "@earendil-works/pi-durable";
import {
  formatAgentMessage,
  type AgentDirectoryAgentRow,
  type AgentDirectorySessionRow,
  type AgentMessageSender,
} from "@stella/contracts/agent-directory";
import { DEFAULT_CODEX_MODEL, fastModeModel, splitPlanSpeed } from "@stella/contracts/agent-engine";
import { chatGptAccessFingerprint, CHATGPT_RENEWAL_FAILED_ERROR, CHATGPT_SIGN_IN_ENDED_ERROR } from "@stella/contracts/chatgpt-siwc";
import { fitChatGptModel } from "@stella/contracts/engine-model-catalog";
import type { LocalAgentPause } from "@stella/contracts/agent-pause";
import type { TurnHold } from "@stella/contracts/turn-hold";
import type { AgentAttemptOutcome } from "@stella/contracts/agent-status";
import { PLACED_AGENT_JOINED, PLACED_AGENT_STOPPED, PLACED_AGENT_SWITCHED, PLACED_CALL_PREFIX } from "../stella/agents.ts";
import { agentStopMissText, type AgentMessageDelivery, type AgentStopResult } from "@stella/contracts/backend/agent-threads";
import { agentReportReceipt, parseAgentReportId } from "@stella/contracts/backend/agent-reports";
import { agentInputAction, agentInputSender, isAutomaticInputId, isOwnWakeId, type AgentInputSender } from "@stella/contracts/agent-rules";
import { deviceEngineSignIns, deviceModelRefusal, type ExecutionContextSnapshot, type ExecutionDestination } from "@stella/contracts/execution-context";
import type { AccountStanding } from "@stella/contracts/account-standing";
import { extractLocalFileLinkPaths } from "@stella/contracts/local-file-links";
import { reactionEntryData, splitMessageReplyRefs } from "@stella/contracts/reply-refs";
import { answerEngineOf } from "@stella/contracts/telemetry/answer-engine";
import {
  isPiAgentText,
  mergePiEntries,
  piEntriesForClients,
  piMessageText,
  piEventsForClients,
  piUserHidden,
  piUserView,
  withSentAfterEntry,
  type PiChatEvent,
  type PiChatEventsPayload,
  type PiChatAgentsResult,
  type PiChatBrainAway,
  type PiChatBrainResult,
  type PiChatImportLocalResult,
  type PiChatWelcomeResult,
  type PiChatMoveTarget,
  type PiChatOlderResult,
  type PiChatRequest,
  type PiChatSendStatus,
  type PiSendResult,
  type PiChatWatchResult,
  PI_CHAT_UNCONFIRMED_SEND,
  type PiEntry,
  type PiPartMarks,
  type PiUserMessage,
} from "@stella/contracts/pi-chat";
import type { AgentReportEnvelope } from "@stella/contracts/agent-wake-prompt";
import { EARLIER_TOOL_RESULT_CHARS } from "@stella/contracts/context-handoff";
import type { JournalErased } from "@stella/contracts/journal-checkpoint";
import type { P2pTurnWithdrawn } from "@stella/contracts/p2p";
import { WELCOME_VERSION, welcomeAssistantMessage } from "@stella/contracts/welcome-message";
import { parseInstallGuide } from "@stella/contracts/install-source";
import type { DeviceSigner } from "@stella/node-shared/home/device";
import {
  offersAgentTools,
  openStellaHarness,
  type OpenStellaHarness,
  orchestratorAgent,
  STELLA_DEFAULT_ALIAS,
  stellaModelRef,
} from "../harness.ts";
import { fitForHandover } from "../stella/handover.ts";
import { messagesBefore, type QuotesHeld } from "../stella/erased-cleanup.ts";
import { clockStamp } from "../stella/clock-stamp.ts";
import {
  isOpusModel,
  isSafeguardBlock,
  SAFEGUARD_CARD_TYPE,
  SAFEGUARD_CONTINUE_PROMPT,
  safeguardModelLabel,
  safeguardNotice,
  type SafeguardAction,
  type SafeguardBlockInfo,
  type SafeguardCard,
  type SafeguardEvent,
  type SafeguardFold,
} from "@stella/contracts/safeguard-block";
import {
  clearContext,
  entriesOfJournalSpan,
  entriesSinceLastReply,
  noteInTimeline,
  noteSafeguardEvents,
  readSafeguardFold,
  removeFromContext,
  SAFEGUARD_ENTRY_KIND,
  type SafeguardEntryData,
} from "../stella/safeguard.ts";
import { StellaMessageIdsDoc } from "../stella/message-ids.ts";
import { JournalSyncDoc, type JournalScrub, recordEngineCompaction, SCRUB_PASS } from "../stella/journal-sync.ts";
import {
  agentRunOutcome,
  noteRemoteReport,
  remoteAgentHome,
  STELLA_AGENTS_DOC_KIND,
  StellaAgentsDoc,
  type AgentDirectoryHost,
  type AgentModelChoice,
  type AgentSubtreeStop,
  type RemoteAgentHost,
  type RunsOn,
  unansweredText,
} from "../stella/agents.ts";
import { agentToolSelection, type StellaToolHost } from "../stella/host-tools.ts";
import {
  parseStellaModelId,
  STELLA_PROVIDER_ID,
  stellaProvider,
  type StellaGatewayAccess,
  type StellaModelSpec,
} from "../provider/stella.ts";
import {
  byokModels,
  CHATGPT_PROVIDER_ID,
  parseModelPick,
  stellaCredentialStore,
  storeOnlyAuthContext,
  type DirectModelResolver,
  type ModelPick,
  type StellaCredentialAccess,
} from "../provider/byok.ts";
import { raceAbort } from "../provider/credential-abort.ts";
import { effectiveContextModels } from "../provider/effective-context.ts";
import { STAND_IN_GATEWAY_ORIGIN, standInActive, standInGatewayAccess, standInModels } from "../provider/stand-in.ts";
import type { Api, Model } from "@earendil-works/pi-ai";
import { isAccountProviderId } from "@stella/contracts/backend/providers";
import { accountProviderOfRegistryId, accountRegistryId } from "../provider/account-byok-ids.ts";
import { BunSqliteDatabase, openBunSqliteStorage } from "../storage/bun-sqlite.ts";
import { scrubAgentThreads, scrubFound } from "../storage/agent-thread-scrub.ts";
import { takeWriterLock } from "../storage/writer-lock.ts";
import { historyIndexes } from "../storage/history-index.ts";
import { chatFileStem, localWorkDir } from "@stella/node-shared/storage/chat-files";
import { readForgottenChats, writeForgottenChats } from "@stella/node-shared/storage/forget-chats";
import { plainRecord, readJsonFile, readTextFile, UNREAD_RETRY_MS, writeJsonFile, writeTextFile } from "../storage/json-file.ts";
import { PLAN_READINGS_FILE } from "@stella/contracts/plan-usage";
import { planReadings } from "./plan-readings.ts";
import { copiedMessage, type AccountCopy, type CopiedMessage } from "../storage/account-copy.ts";
import { sweepForgottenChats, type ForgottenChats, type UnsentReason } from "../storage/forget-chats.ts";
import { storeCopies } from "../storage/format-guard.ts";
import { ERASE_ROUND_MS, quotesHeld, startErase, type EraseCommand, type EraseProcess } from "../storage/erase-process.ts";
import type { StellaPlacement } from "../stella/placement.ts";
import { desktopAgentsHost, desktopEnvironments } from "./desktop-agents.ts";
import { desktopExecution, type DesktopBrain, type DesktopDevices, type DesktopExecution } from "./desktop-execution.ts";
import type { DeviceDestination } from "@stella/contracts/turn-plane/placement";
import {
  PI_BRAIN_ELSEWHERE_CODE,
  piBrainArrival,
  piBrainPreferredDevice,
  piBrainReturnsTo,
  rankFallbackDevices,
  samePiBrainHost,
  type PiBrainRecord,
} from "@stella/contracts/turn-plane/pi-brain";
import type { LiveProviderModel } from "@stella/contracts/provider-live-models";
import { journalMirror, journalTurnGate, placedTaskGate, type DesktopJournal, type JournalMirror } from "./desktop-journal.ts";
import { createStellaUpdateNotes } from "./stella-update-notes.ts";
import { STELLA_UPDATE_NEWS_MS, STELLA_UPDATES_NOTED_FILE } from "@stella/contracts/stella-updates";
import { StellaAgentDoc } from "../stella/agent-doc.ts";
import { localLogMirror, type DesktopLocalLog, type LocalLogMirror } from "./desktop-local-log.ts";
import { desktopGatewayAccess, resolveStellaModels } from "./desktop-gateway.ts";
import { desktopContextSources, desktopPresenceSource } from "./desktop-sources.ts";
import { presenceAwayLine } from "@stella/contracts/backend/presence";
import { wrapSystemReminder } from "@stella/contracts/system-reminders";
import { afterStop, endUnfinished, stopPromptTurn, stopStella, stopTurn } from "../stella/stop.ts";
import {
  watchConversationEvents,
  type ConversationEvents,
} from "../stella/conversation-events.ts";
import { conversationHistoryQuery } from "../stella/own-history.ts";
import type { ClaudeCodeEngine, ClaudeCodeStatus } from "../engine/claude-code.ts";
import { ANTIGRAVITY_CLI_ENGINE_EXTENSION, ANTIGRAVITY_CLI_PROVIDER_ID, CLAUDE_CODE_PROVIDER_ID, engineExtensionChange, onAntigravityCli, onClaudeCode, onCliEngine, sameBaseModel } from "../engine/selection.ts";
import { agentLogDeviceHolder, type AgentLogCalls } from "@stella/contracts/backend/agent-logs";
import type { AgentThreadCalls } from "@stella/contracts/backend/agent-threads";
import type { ActivityNotificationKind } from "@stella/contracts/backend/devices";
import { agentLogSync, importAgentLog, type AgentLogTransport } from "../stella/agent-log-sync.ts";
import { agentMoveModel } from "../stella/agent-move-model.ts";
import { asksForSwitch, moveEnds, movedAgentBrief, switchedBrainBrief, type AgentMove } from "../stella/execution.ts";
import { fetchWithDeadline, REQUEST_BUDGET_MS, withDeadline } from "@stella/contracts/request-deadline";
import { UPKEEP_MODELS, UPKEEP_REASONING } from "@stella/contracts/upkeep";
import { ALWAYS_ON_CHATGPT_MODELS, ALWAYS_ON_PLAN_ORDER, alwaysOnChatGptModel, TOP_TIER_PLAN_NAMES, type TopTierPlan } from "@stella/contracts/always-on";
import { chatGptModelsOutOfUsage } from "../provider/chatgpt-usage.ts";
import { boundedReplay } from "../stella/doc-checkpoint.ts";
import { applyViewRestore } from "@stella/runtime/kernel/tools/view-restore";
import { endTaskProcesses } from "@stella/runtime/kernel/shared/task-processes";

const HISTORY_PAGE = 200;
const NOT_TAKEN_ELSEWHERE = "not_taken";
const RELAY_FAILED_TEXT = "Stella runs on another computer right now, and this message couldn't reach her there.";
const CLIENT_PAGE_BYTES = 2 * 1024 * 1024;
const VOICE_HISTORY_ENTRIES = 200;
const LINKED_FILE_ENTRIES = 500;
const JOURNAL_CATCH_UP_MS = 3_000;
/** How often a chat that goes on meanwhile is looked through again before its clean-up waits for a quieter time. */
const ERASE_LOOKS = 3;
/** How long a chat may take to close for a change to its stored file before that is put off. */
const CHAT_CLOSE_WAIT_MS = 30_000;
/** A chat on screen that couldn't be opened again is tried again this often. */
const WATCH_AGAIN_MS = 5_000;
/** After a file couldn't be cleaned: the first wait, doubled each time up to the longest. */
const SCRUB_RETRY_MS = 10 * 60_000;
const SCRUB_RETRY_MAX_MS = 24 * 60 * 60_000;
const IDLE_CHECK_MS = 30_000;
const NOTICE_SIGN_IN_WAIT_MS = 10_000;
/** What was let through on its own, not while its chat was held, gets this long to be in the chat's store. */
const BEGINS_MS = 2 * IDLE_CHECK_MS;
/** Stands for an account that wasn't known. Nobody is it, so the work waits until someone writes. */
const UNKNOWN_ACCOUNT = "?";
/** How long until a file that says whose work it is, and couldn't be read, is read again. */
const UNREAD_AGAIN_MS = 30_000;
const NOTES_REBUILD_ATTEMPTS = 2;
const MODELS_READY_WAIT_MS = 30_000;
const PLACED_MODELS_WAIT_MS = 120_000;
const NOTE_APPEND_ATTEMPTS = 20;
const NOTE_APPEND_RETRY_MS = 15_000;
const REPORT_PLACED_POLL_MS = 1_000;
const REPORT_ADMIT_ROUNDS = 8;
const CLAUDE_SIGN_IN_NOTE_AFTER_MS = 3 * 60_000;
const CLAUDE_SIGN_IN_EPISODE_GRACE_MS = 45 * 60_000;
const CLAUDE_SIGN_IN_BACK_AFTER_MS = 60_000;
const CLAUDE_SIGN_IN_ALERT_AFTER_MS = 8 * 60_000;
const FOLLOW_MS = 2_000;
const ACCOUNT_WAIT_MS = 20_000;
const NOT_OWNER_RECHECK_MS = 24 * 60 * 60_000;
/** How long a chat nobody knows the account of waits to hear whether it is the one signed in. */
const OWNER_ANSWER_MS = 5_000;
const FOLLOW_BACKOFF_MAX_MS = 60_000;
const GONE_RECHECK_MS = CONVERSATION_GONE_RECHECK_MS;
const BRAIN_TTL_MS = 5_000;
const BRAIN_WATCH_MS = 10_000;
const BRAIN_HANDOFF_WAIT_MS = 5 * 60_000;
const EXECUTION_CONTEXT_TTL_MS = 1_000;
const PROVIDER_RETRY_MS = 5_000;
const PROVIDER_RETRY_MAX_MS = 5 * 60_000;
const DIRECTORY_TIMEOUT_MS = 5_000;
const AGENT_MESSAGE_TIMEOUT_MS = 15_000;
const AGENT_MOVE_TIMEOUT_MS = 25_000;
const AGENT_REPORT_REQUEST_PREFIX = "agent-report:";
const PROMPT_SCAN_PAGE = 200;
const IMPORT_BATCH_ROWS = 200;
const IMPORT_BATCH_BYTES = 3 * 1024 * 1024;
const ENGINE_OK_TTL_MS = 10_000;
const MAX_IDLE_RESIDENT_CHATS = 8;

export type ResumedTask = { threadId: string; description: string; startedBy?: AgentMessageSender };
export type ResumedChat = { conversationId: string; agents: ResumedTask[] };

export class OwnPlanRefused extends Error {
  override readonly name = "OwnPlanRefused";
}

export const restartNoteText = (
  computer: { name: string; deviceId?: string },
  at: number,
  agents: ReadonlyArray<ResumedTask & { now?: { status: string; stopped?: true; error?: string } }>,
  options?: { helpers?: true },
): string => {
  const where = computer.deviceId ? `${computer.name} (device_id: ${computer.deviceId})` : computer.name;
  const line = (agent: ResumedTask) => `- ${agent.description} (thread_id: ${agent.threadId})`;
  const continuing = agents.filter((agent) => !agent.now || agent.now.status === "running");
  const finished = agents.filter((agent) => agent.now?.status === "completed" && !agent.now.stopped);
  const stopped = agents.filter((agent) => agent.now?.stopped);
  const failed = agents.filter((agent) => agent.now?.status === "error" && !agent.now.stopped);
  return [
    "[Computer restarted]",
    `Stella restarted on ${where} at ${new Date(at).toISOString()} (an update, restart, quit or crash). The ${options?.helpers ? "helpers you started there" : "tasks"} below were running there and picked up where they were by themselves, with their context; a step that was mid-way when it stopped was either redone (when safe) or reported to the task as interrupted.`,
    ...(continuing.length ? ["Continuing:", ...continuing.map(line)] : []),
    ...(finished.length ? ["Resumed and since finished (their reports come as usual):", ...finished.map(line)] : []),
    ...(stopped.length ? ["Stayed stopped (stopped while that computer was off):", ...stopped.map(line)] : []),
    ...(failed.length
      ? ["Could not continue:", ...failed.map((agent) => `${line(agent)}: ${agent.now?.error?.trim() || "it failed after the restart"}`)]
      : []),
    options?.helpers
      ? "Nothing needs doing: their reports come to you as usual, so end your turn waiting again unless one could not continue and you need to act on it."
      : "This is for your awareness only: nothing needs doing and no reply is expected. Mention it to the user only if it matters to what they ask.",
  ].join("\n");
};

export const claudeSignInNoteText = (
  computer: { name: string; deviceId?: string },
  since: number,
  held: { email?: string; reply: boolean; tasks: ReadonlyArray<ResumedTask>; cause?: "keychain" },
): string => {
  const where = computer.deviceId ? `${computer.name} (device_id: ${computer.deviceId})` : computer.name;
  if (held.cause === "keychain") {
    return [
      "[Claude login not found in Keychain]",
      `Claude Code on ${where} can't answer since ${new Date(since).toISOString()}: it reports "Not logged in" because ordinary Keychain lookups on that Mac no longer find its Claude login${held.email ? ` (${held.email})` : ""}, although the login is still saved in the login keychain. Usually the login keychain was taken off the Mac's Keychain search list (a command changed it). The sign-in has not ended and nothing was signed out, so don't tell the user to sign in again. Waiting there:`,
      ...held.tasks.map((task) => `- ${task.description} (thread_id: ${task.threadId})`),
      ...(held.reply ? ["- your own reply in this chat"] : []),
      `They continue by themselves, with their context, once the Keychain finds the login again; they give up after 12 hours. Until then history.threads() shows them as waiting for a Claude sign-in, and messages to them wait too.`,
      "Only the user can put the login keychain back on the search list (tasks are not allowed to change Keychain settings): in Terminal on that Mac, `security list-keychains -d user` shows the list, and `security list-keychains -d user -s ~/Library/Keychains/login.keychain-db` (plus any other keychains they keep there) restores it. Tell them when they're next around. A task that can't wait can be carried on elsewhere with send_message's destination (the cloud or another computer), or stopped.",
    ].join("\n");
  }
  return [
    "[Claude sign-in needed]",
    `Claude Code on ${where} can't answer since ${new Date(since).toISOString()}: its Claude sign-in${held.email ? ` (${held.email})` : ""} there has ended or was refused, so work there that runs on Claude waits for a sign-in instead of failing. Waiting there:`,
    ...held.tasks.map((task) => `- ${task.description} (thread_id: ${task.threadId})`),
    ...(held.reply ? ["- your own reply in this chat"] : []),
    `They continue by themselves, with their context, as soon as someone signs in to Claude on ${computer.name} (in the Account menu there), or when the login answers again (that computer tries it every few minutes, in case Anthropic refused it by mistake); they give up after 12 hours. Until then history.threads() shows them as waiting for a Claude sign-in, and messages to them wait too.`,
    "Only the user can sign in, so tell them when they're next around if it matters to them. A task that can't wait can be carried on elsewhere with send_message's destination (the cloud or another computer), or stopped.",
  ].join("\n");
};

export type AgentRecord = { conversationId: string; threadId: string; attempt: number } & (
  | { kind: "waiting"; text: string; waitingFor: string; wakers?: string[] }
  | { kind: "finished" }
  | { kind: "ended"; outcome: AgentAttemptOutcome; text?: string }
  | { kind: "reported"; status: AgentAttemptOutcome; report: string }
  | { kind: "stopped" }
);
export type DesktopChatsOptions = {
  dataDir: string;
  placementSettled?(): Promise<void>;
  /** Starts the process that takes erased rows out of a stored chat. */
  eraseCommand(): EraseCommand;
  /** An erase's clean-up has run: what else keeps old copies of erased rows (stella.sqlite's -wal) can let go of them. */
  cleanedAfterErase?(): void;
  deviceId?: string;
  computerName?: string;
  workspace: string;
  siteAuth(): { baseUrl: string; authToken: string } | null;
  trialSite?(): { baseUrl: string } | null;
  refreshAuthToken?(): Promise<string | null | undefined>;
  getDeviceSigner(): Promise<DeviceSigner> | DeviceSigner;
  memoryEnabled?(): boolean;
  executionContext?(): Promise<ExecutionContextSnapshot | undefined>;
  accountStanding?(): Promise<AccountStanding | undefined>;
  stellaModel?(): string | undefined;
  fastMode?(provider: string): boolean;
  topTierPlans?(): Promise<TopTierPlan[]>;
  /** The account's Always-on Stella is on and it has a top-tier plan connected. */
  alwaysOn?(): Promise<boolean>;
  credentials?: StellaCredentialAccess;
  chatGptSignIn?: () => "signed_in" | "ended" | "none";
  resolveDirectModel?: DirectModelResolver;
  listedModel?: (provider: string, modelId: string) => LiveProviderModel | undefined;
  thinkingLevel?(): ModelThinkingLevel;
  shellEnv?(target: { conversationId: string; agentId?: string; cwd: string }): Record<string, string> | undefined;
  tools?(conversationId: string): StellaToolHost;
  journal?(conversationId: string): DesktopJournal | undefined;
  account?(): string | null;
  /** Whose sign-in the tools of a chat's work use, kept over a restart. `now` is null for a guest. */
  workAccounts?: {
    now(): string | null;
    of(conversationId: string): string | undefined;
    note(conversationId: string, account: string | undefined): void;
    /** Work is under way here that nobody is signed in for: the next account to sign in is the one it belongs to. */
    waits(conversationId: string, waits: boolean): void;
    /** It got its account that way. */
    claimed(conversationId: string): boolean;
    /** When the chat's work last went from one account to another. */
    since(conversationId: string): number;
    commandsRunning(conversationId: string): boolean;
    refused(): Error;
    /** Whether this sign-in is another account's than the one whose work runs. */
    others(token: string | undefined): boolean;
    run<T>(conversationId: string, call: () => T): T;
    forget(conversationIds: readonly string[]): void;
    /** The same calls, each made for this chat's work. */
    bind<T extends object>(conversationId: string, calls: T): T;
  };
  /** Who is signed in, null for nobody, also while there is no token, as without a connection. Undefined: not known. */
  signedInAs?(): string | null | undefined;
  /** Somebody may be signed in, and who isn't known yet. */
  signInPending?(): boolean;
  /** A chat that waited goes on now, so what was left for it is due: `resumeActive(true)` and the stopped commands. */
  goesOn?(): void;
  /** What the app database still holds of this chat that the account doesn't have. */
  waitsForAccount?(conversationId: string): "outbox" | "dead" | undefined;
  /** Nothing opens this local chat any more, and `to`, where it was copied, isn't on another server. */
  isCopyLeftOver?(conversationId: string, to?: string): boolean;
  /** The server confirmed each of these batches of a local chat copied to `to`. */
  gotBatches?(conversationId: string, to: string, batches: number): boolean;
  /** What the app database and the local journals still hold of removed chats, sent rows included, stays readable until this. */
  eraseRows?(conversationIds: readonly string[]): void;
  /** A local chat whose schedules may go where it was copied: never the private one, and only on Stella's own server. */
  mayFollowCopy?(conversationId: string): boolean;
  /** An erase took messages out of this chat. `cleaning`: this computer's copy is being cleaned for it now. */
  erased?(conversationId: string, erased: JournalErased, cleaning: boolean): void;
  /** The sessions saved under this key hold what was erased: none is sent or picked up again. */
  forgetSavedSessions?(sessionKey: string): void;
  claudeCodeEngine?: ClaudeCodeEngine;
  claudeCodeProblem?(): Promise<string | undefined>;
  antigravityCliEngine?: ClaudeCodeEngine;
  antigravityCliProblem?(): Promise<string | undefined>;
  cloudThreads?(conversationId: string): DesktopEngineAgents | undefined;
  deviceAgents?(conversationId: string): DesktopDeviceAgents | undefined;
  devices?(conversationId: string): DesktopDevices | undefined;
  agentLogs?: {
    append(args: AgentLogCalls["agentLogs.append"]["args"]): Promise<AgentLogCalls["agentLogs.append"]["result"]>;
    read(args: AgentLogCalls["agentLogs.read"]["args"]): Promise<AgentLogCalls["agentLogs.read"]["result"]>;
  };
  agentHandoff?(
    args: Omit<AgentThreadCalls["agentThreads.handoff"]["args"], "ownerGeneration" | "fromDeviceId">,
  ): Promise<{ where: string }>;
  agentSettleMove?(
    conversationId: string,
    args: Omit<AgentThreadCalls["agentThreads.settleMove"]["args"], "ownerGeneration">,
  ): Promise<AgentThreadCalls["agentThreads.settleMove"]["result"]>;
  flushClaudeSessions?(): Promise<void>;
  brain?(conversationId: string): DesktopBrain | undefined;
  localSessions?(): Array<{ conversationId: string; title: string; updatedAt: number }>;
  onOtherServer?(conversationId: string): boolean;
  agentThreads?: {
    directory(
      conversationId: string,
      threadIds?: string[],
    ): Promise<{ agents: AgentDirectoryAgentRow[]; sessions: AgentDirectorySessionRow[] }>;
    message(args: { messageId: string; to: string; text: string; from: AgentMessageSender; model?: string }): Promise<AgentMessageDelivery>;
    stop(args: { conversationId: string; threadId: string; controlRequestId: string; requesterThreadId?: string }): Promise<AgentStopResult>;
    note(args: { noteId: string; conversationId: string; fromThreadId: string; text: string; toThreadId?: string }): Promise<void>;
    move?(
      args: Omit<AgentThreadCalls["agentThreads.move"]["args"], "ownerGeneration" | "execution">,
    ): Promise<AgentThreadCalls["agentThreads.move"]["result"]>;
    settleMove?(
      args: Omit<AgentThreadCalls["agentThreads.settleMove"]["args"], "ownerGeneration">,
    ): Promise<AgentThreadCalls["agentThreads.settleMove"]["result"]>;
    noteModel?(
      args: Omit<AgentThreadCalls["agentThreads.noteModel"]["args"], "ownerGeneration" | "deviceId">,
    ): Promise<AgentThreadCalls["agentThreads.noteModel"]["result"]>;
    history?(args: AgentLogCalls["agentLogs.history"]["args"]): Promise<AgentLogCalls["agentLogs.history"]["result"]>;
    sessionHistory?(conversationId: string, query: Record<string, unknown>): Promise<unknown>;
  };
  agentStarted?(agent: {
    conversationId: string;
    threadId: string;
    description: string;
    attempt: number;
    parentThreadId?: string;
    scheduled?: true;
  }): void;
  agentRunEnded?(agent: {
    conversationId: string;
    threadId: string;
    interrupted: boolean;
    waiting: boolean;
    finished?: boolean;
    report?: string;
  }): void;
  agentRecord?(record: AgentRecord): void;
  endAgentShells?(threadId: string): Promise<number>;
  endAgentCodeRuntime?(threadId: string): Promise<number>;
  endedCommands?(threadId: string): Promise<string | undefined>;
  handoffAtTokens?: number;
  wakeSources?(threadId: string): Promise<string[]>;
  startedWakeSince?(threadId: string, since: number): Promise<boolean>;
  localLog?(conversationId: string): DesktopLocalLog | undefined;
  usageLimits?: {
    note(args: {
      conversationId: string;
      holdId: string;
      state: "held" | "resumed";
      threadId?: string;
      until?: number;
      monthly?: boolean;
      offer?: UsageLimitOffer;
    }): Promise<void>;
    resume(args: { conversationId: string; requestId: string; switch?: true }): Promise<{ cloud: number }>;
  };
  signInAlert?(args: {
    provider: "claude";
    state: "held" | "cleared";
    computer: string;
    tasks: number;
    reply: boolean;
  }): Promise<unknown>;
  notifyActivity?(account: string, args: { kind: ActivityNotificationKind; taskId: string; title?: string }): Promise<void>;
  safeguards?: {
    resolve(args: { conversationId: string; action: SafeguardAction; requestId: string }): Promise<unknown>;
  };
  simulateSafeguardBlocks?: boolean;
  setStellaModel?(pick: string): void | Promise<void>;
  emit(payload: PiChatEventsPayload): void;
  planReadingsChanged?(): void;
  report(error: unknown): void;
};

export type DesktopDeviceAgents = {
  start(args: { key: string; deviceId: string; description: string; prompt: string; model?: string; parentThreadId?: string }): Promise<{
    threadId: string;
    waitingForDevice: boolean;
  }>;
  message(args: { key: string; threadId: string; description: string; message: string; framed?: boolean; model?: string }): Promise<"steered" | "resumed">;
  stop(threadId: string): Promise<AgentStopResult | void>;
};

export type DesktopEngineAgents = {
  start(args: {
    key: string;
    description: string;
    prompt: string;
    model: string;
    parentThreadId?: string;
    workspace?: import("@stella/contracts/turn-plane/turn-start").AgentWorkspaceSize;
  }): Promise<{ threadId: string; note?: string }>;
  message(args: { key: string; threadId: string; description: string; message: string; framed?: boolean; model?: string }): Promise<"steered" | "resumed">;
  stop(threadId: string): Promise<AgentStopResult | void>;
};

type DeliveredReport = { requestId: string; text: string; agentReport?: AgentReportEnvelope; untilPlaced?: true };

type VoiceHistoryItem = { role: "user" | "assistant"; content: string; timestamp: number };

type Chat = {
  /** Opened while its account isn't signed in: it can be read, and nothing in it runs. */
  paused: boolean;
  harness: Harness;
  root: Conversation;
  refreshTools(): void;
  startAgent: OpenStellaHarness["startAgent"];
  agentRecords: OpenStellaHarness["agentRecords"];
  threadHistory: OpenStellaHarness["threadHistory"];
  messageAgent: OpenStellaHarness["messageAgent"];
  stopAgent: OpenStellaHarness["stopAgent"];
  agentStanding: OpenStellaHarness["agentStanding"];
  recheckWaiting: OpenStellaHarness["recheckWaiting"];
  runPlacedAgent: OpenStellaHarness["runPlacedAgent"];
  keptModel: OpenStellaHarness["keptModel"];
  steerPlacedAgent: OpenStellaHarness["steerPlacedAgent"];
  mirror?: JournalMirror;
  agentLog?: ReturnType<typeof agentLogSync>;
  sharedJournal: boolean;
  modelsReady: Promise<void>;
  journalAdvanced?(): void;
  localLog?: LocalLogMirror;
  execution: DesktopExecution;
  stream?: ConversationEvents;
  attachDeferred?: () => Promise<void>;
  /** A fresh journal's history fill still running behind a deferred legacy import. */
  historyFill?: Promise<void>;
  safeguardStream: { stop(): Promise<unknown> };
  watchers: number;
  admissionPins: number;
  agentsObserved?: boolean;
  idleCheck: ReturnType<typeof setInterval>;
  followCheck: ReturnType<typeof setInterval>;
  locale?: string;
  lastUsedAt: number;
  promptIds: Set<string>;
  promptIndexReady: boolean;
  promptIndexLoading?: Promise<void>;
  voiceHistoryCache?: { throughId: number; window: Array<{ id: number; item?: VoiceHistoryItem }> };
};

const context = BACKGROUND_CONTEXT;

const AGENTS_CHANGED_MS = 250;

/** Submitting, waiting and stopping all start a store's tasks, so a paused chat refuses them, for its helpers too. */
const startNothing = (harness: Harness, root: Conversation): void => {
  const refuse = async (): Promise<never> => {
    throw new Error("This chat waits until its account is signed in.");
  };
  const still = <T extends Conversation | undefined>(conversation: T): T =>
    conversation && Object.assign(conversation, { submit: refuse, admit: refuse, compact: refuse, reset: refuse, abort: refuse, waitForIdle: refuse });
  const conversation = harness.conversation.bind(harness);
  Object.assign(harness, {
    signal: refuse,
    waitForTask: refuse,
    waitForIdle: refuse,
    conversation: async (...args: Parameters<typeof conversation>) => still(await conversation(...args)),
  });
  still(root);
};

const CLOUD_THREAD_ENGINE = "cloud-thread";

const LocaleDoc = defineDoc<{ locale?: string }>({
  kind: "stella.locale",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "current",
  initial: () => ({}),
  checkpointWhen: boundedReplay,
});

const AccountCopyDoc = defineDoc<AccountCopy>({
  kind: "stella.account-copy",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ ends: [] }),
  checkpointWhen: boundedReplay,
});

const fileName = (conversationId: string): string => `${chatFileStem(conversationId)}.sqlite`;

/** A chat with work under way, with its account only while that isn't in a file of its own. */
type ActiveEntry = string | { id: string; account: string };
const activeList = (value: unknown): ActiveEntry[] | undefined =>
  Array.isArray(value)
    ? value.filter(
        (entry): entry is ActiveEntry => typeof entry === "string" || (typeof entry?.id === "string" && typeof entry.account === "string"),
      )
    : undefined;

const git = (cwd: string, args: string[]): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile("git", ["-C", cwd, ...args], { timeout: 10_000, maxBuffer: 1024 * 1024, windowsHide: true }, (error, stdout) =>
      error ? reject(error) : resolve(stdout),
    );
  });

const workLeftBehind = async (cwd: string): Promise<string | undefined> => {
  const inside = await git(cwd, ["rev-parse", "--is-inside-work-tree"]).catch(() => "");
  if (inside.trim() !== "true") return undefined;
  const changed = (await git(cwd, ["status", "--porcelain"]).catch(() => "")).split("\n").filter((line) => line.trim()).length;
  const branch = (await git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => "")).trim();
  const upstream = await git(cwd, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]).catch(() => "");
  const ahead = upstream.trim()
    ? Number((await git(cwd, ["rev-list", "--count", "@{u}..HEAD"]).catch(() => "0")).trim()) || 0
    : 0;
  const remotes = upstream.trim() ? "" : (await git(cwd, ["remote"]).catch(() => "")).trim();
  const unpushed =
    remotes && !(await git(cwd, ["branch", "-r", "--contains", "HEAD"]).catch(() => "")).trim();
  const parts = [
    ...(changed > 0 ? [`${changed} uncommitted change${changed === 1 ? "" : "s"}`] : []),
    ...(ahead > 0 ? [`${ahead} commit${ahead === 1 ? "" : "s"} on ${branch} not pushed`] : []),
    ...(unpushed ? [`commits on ${branch || "HEAD"} that no remote has`] : []),
  ];
  return parts.length > 0 ? `${cwd} has ${parts.join(" and ")}.` : undefined;
};

export function desktopChats(options: DesktopChatsOptions) {
  const chats = new Map<string, Promise<Chat>>();
  const retiringChats = new Map<string, Promise<void>>();
  let executionContextRead: { snapshot?: ExecutionContextSnapshot; at: number; pending?: Promise<void> } = { at: 0 };
  const sharedExecutionContext = async (): Promise<ExecutionContextSnapshot | undefined> => {
    const loadOnce = () =>
      (executionContextRead.pending ??= (async () => {
        const read = options.executionContext;
        const snapshot = read
          ? await withDeadline(
              { label: "Reading your devices", timeoutMs: REQUEST_BUDGET_MS.lookup },
              async () => await read(),
            ).catch(() => undefined)
          : undefined;
        executionContextRead = {
          snapshot: snapshot?.devicesKnown || !executionContextRead.snapshot ? snapshot : executionContextRead.snapshot,
          at: steadyNow(),
        };
      })());
    if (executionContextRead.at === 0 || steadyNow() - executionContextRead.at >= EXECUTION_CONTEXT_TTL_MS) await loadOnce();
    return executionContextRead.snapshot;
  };
  const placedIn = new Map<string, string>();
  const placedRuns = new Map<string, { runKey: string; cancel: AbortController; ended: Promise<void> }>();
  const placedThreads = new Map<string, string>();
  const directory = path.join(options.dataDir, "agent");
  const historyIndex = historyIndexes(path.join(directory, "history-index"));
  const readings = planReadings({
    file: path.join(directory, PLAN_READINGS_FILE),
    changed: () => options.planReadingsChanged?.(),
    report: options.report,
  });

  const activeFile = path.join(directory, "active.json");
  /**
   * Whose work is under way in a chat kept on this computer only: the account, in a file of the chat's own, so that
   * noting it never depends on reading the others. Work begun with nobody signed in has none.
   */
  const localWorkFile = (conversationId: string) => path.join(localWorkDir(options.dataDir), chatFileStem(conversationId));
  const threadsFile = path.join(directory, "threads.json");
  const ownersFile = path.join(directory, "owners.json");
  const withoutChats = async <T>(file: string, shape: (value: unknown) => T | undefined, drop: (held: T) => unknown) => {
    const held = await readJsonFile<T | undefined>(file, shape, () => undefined, options.report);
    if (held !== undefined) await writeJsonFile(file, drop(held));
  };
  /** First of all, and everything here that opens a chat or reads those lists waits for it. */
  const swept: Promise<ForgottenChats> = sweepForgottenChats({
    dataDir: options.dataDir,
    fileName,
    waiting: (conversationId) => options.waitsForAccount?.(conversationId),
    dropped: async (conversationIds) => {
      if (conversationIds.length === 0) return;
      const gone = new Set<unknown>(conversationIds);
      await withoutChats(activeFile, activeList, (entries) => entries.filter((entry) => !gone.has(typeof entry === "string" ? entry : entry.id)));
      await withoutChats(threadsFile, plainRecord, (index) => Object.fromEntries(Object.entries(index).filter(([, id]) => !gone.has(id))));
      await withoutChats(ownersFile, plainRecord, (index) => Object.fromEntries(Object.entries(index).filter(([id]) => !gone.has(id))));
      options.workAccounts?.forget(conversationIds);
      for (const conversationId of conversationIds) await rm(localWorkFile(conversationId), { force: true }).catch(options.report);
    },
    isCopyLeftOver: (conversationId, to) => options.isCopyLeftOver?.(conversationId, to) === true,
    gotBatches: (conversationId, to, batches) => options.gotBatches?.(conversationId, to, batches) === true,
    eraseRows: (conversationIds) => options.eraseRows?.(conversationIds),
    report: options.report,
  }).catch((error: unknown) => {
    options.report(error);
    return { gone: [], left: [], unsent: {}, copies: [], attached: {} };
  });
  let active: Promise<Set<string>> | undefined;
  let activeNow: ReadonlySet<string> = new Set();
  let saving = Promise.resolve();
  /**
   * What the files in `local-work` say, "" for nobody, undefined for work begun just now while it isn't known who is
   * signed in. One that couldn't be read isn't here.
   */
  const localWork = new Map<string, string | undefined>();
  const accountNow = (): string | undefined => (options.signInPending?.() ? undefined : (options.signedInAs?.() ?? ""));
  /** Noted, but not in their files yet. Until then the list of active chats says whose work it is. */
  const unsavedWork = new Set<string>();
  let listNamesWork = false;
  let listWasRead = false;
  let listUnsaved = false;
  const readActive = (value: unknown) => {
    const entries = activeList(value);
    listWasRead = entries !== undefined;
    return entries;
  };
  const localNotes = () => readdir(localWorkDir(options.dataDir)).catch((): string[] => []);
  /** Unread or damaged, the list would be written over without them, and their notes taken for ones left behind. */
  const notedChats = async () => (await localNotes()).filter((name) => existsSync(path.join(directory, `${name}.sqlite`)));
  const activeSet = () =>
    (active ??= swept.then(async () => {
      const entries = await readJsonFile(activeFile, readActive, (): ActiveEntry[] => [], options.report);
      return listWasRead ? entries : await notedChats();
    }).then((entries) => {
      for (const entry of entries) {
        if (typeof entry === "string") continue;
        listNamesWork = true;
        localWork.set(entry.id, entry.account);
        unsavedWork.add(entry.id);
        void saveLocalWork(entry.id);
      }
      return (activeNow = new Set(entries.map((entry) => (typeof entry === "string" ? entry : entry.id))));
    }));
  /** The error if it couldn't be written. */
  const saveActive = async (): Promise<unknown> => {
    const list = [...(await activeSet())].map((id): ActiveEntry => (unsavedWork.has(id) ? { id, account: localWork.get(id) ?? UNKNOWN_ACCOUNT } : id));
    listNamesWork = list.some((entry) => typeof entry !== "string");
    let failed: unknown;
    saving = saving
      .then(() => writeJsonFile(activeFile, list))
      .catch((error: unknown) => {
        failed = error;
        options.report(error);
      });
    await saving;
    listUnsaved = failed !== undefined;
    return failed;
  };
  const unreadReported = new Set<string>();
  const reportUnread = (file: string, error: unknown) => {
    if (unreadReported.has(file)) return;
    unreadReported.add(file);
    options.report(error);
  };
  let readAgain: ReturnType<typeof setTimeout> | undefined;
  /** Null when it can't be told: that work waits, and is looked at again. */
  const localWorkOf = async (conversationId: string): Promise<string | undefined | null> => {
    await activeSet();
    if (!localWork.has(conversationId)) {
      try {
        const account = await readTextFile(localWorkFile(conversationId));
        // Written whole, so an empty one is damaged. It waits until someone writes in the chat.
        if (account !== "" && !localWork.has(conversationId)) localWork.set(conversationId, account ?? "");
      } catch (error) {
        reportUnread(localWorkFile(conversationId), error);
        readAgain ??= setTimeout(() => {
          readAgain = undefined;
          options.goesOn?.();
        }, UNREAD_AGAIN_MS);
        readAgain.unref?.();
      }
    }
    if (!localWork.has(conversationId)) return null;
    // Release 147 already recorded the account of running work, but had no local-work
    // notes. Only import that owner for an active chat, never for an old idle one.
    if (localWork.get(conversationId) === "" && activeNow.has(conversationId)) {
      const owner = options.workAccounts?.of(conversationId);
      if (owner) await noteLocalWork(conversationId, owner);
    }
    return localWork.get(conversationId);
  };
  const saveLocalWork = async (conversationId: string, tries = 0): Promise<void> => {
    const file = localWorkFile(conversationId);
    const account = localWork.get(conversationId);
    saving = saving
      .then(() => (account === "" ? rm(file, { force: true }) : writeTextFile(file, account ?? UNKNOWN_ACCOUNT)))
      .then(
        () => {
          if (localWork.get(conversationId) !== account) return;
          unsavedWork.delete(conversationId);
          // Left there, it would name the wrong account once someone else takes the chat on.
          if (listNamesWork) void saveActive();
        },
        (error: unknown) => {
          if (tries === 0) {
            options.report(error);
            void saveActive();
          }
          const again = setTimeout(() => {
            if (unsavedWork.has(conversationId)) void saveLocalWork(conversationId, tries + 1);
          }, Math.min(500 * 2 ** tries, UNREAD_AGAIN_MS));
          again.unref?.();
        },
      );
    await saving;
  };
  const noteLocalWork = async (conversationId: string, account: string | undefined) => {
    if (localWork.has(conversationId) && localWork.get(conversationId) === account) return;
    localWork.set(conversationId, account);
    unsavedWork.add(conversationId);
    await saveLocalWork(conversationId);
  };
  /** The note of a chat with nothing under way, or that is gone, and what a write that was cut off left. */
  const clearLeftNotes = async () => {
    const notes = await localNotes();
    // With all chats that have a note, if the list itself couldn't be read.
    const ids = await activeSet();
    // Also what began since then: that is in the list or, just before it, in `localWork`.
    const kept = new Set([...ids, ...localWork.keys()].map(chatFileStem));
    for (const name of notes) {
      if (!kept.has(name) || !existsSync(path.join(directory, `${name}.sqlite`))) {
        await rm(path.join(localWorkDir(options.dataDir), name), { force: true }).catch(options.report);
      }
    }
  };
  const markActive = async (conversationId: string, busy: boolean) => {
    const ids = await activeSet();
    if (busy && localWork.has(conversationId) && localWork.get(conversationId) === undefined) await noteLocalWork(conversationId, accountNow());
    if (ids.has(conversationId) === busy) {
      if (listUnsaved) await saveActive();
      return;
    }
    if (conversationId.startsWith("local_")) await noteLocalWork(conversationId, busy ? accountNow() : "");
    if (busy) ids.add(conversationId);
    else ids.delete(conversationId);
    await saveActive();
  };
  const beginning = new Map<string, Promise<void>>();
  const begunAt = new Map<string, number>();
  /**
   * Before anything new starts in a chat. In one kept on this computer only, all of its work is from now on whoever's is
   * signed in, also what was begun there with nobody signed in. If that couldn't be written down, the work would go on
   * with the next person, so it doesn't start.
   */
  const beginWork = async (conversationId: string): Promise<void> => {
    if (!conversationId.startsWith("local_")) return await markActive(conversationId, true);
    // One after the other: what a refused one puts back mustn't undo what another one began meanwhile.
    const mine = (beginning.get(conversationId) ?? Promise.resolve()).then(() => beginLocalWork(conversationId));
    const settled = mine.catch(() => undefined);
    beginning.set(conversationId, settled);
    await settled;
    if (beginning.get(conversationId) === settled) beginning.delete(conversationId);
    await mine;
    begunAt.set(conversationId, steadyNow());
  };
  const beginLocalWork = async (conversationId: string): Promise<void> => {
    // Paused, it refuses what comes next. Only someone writing there changes whose it is, and `submit` notes that.
    if (await waitsForItsAccount(conversationId)) return;
    const ids = await activeSet();
    const before = { active: ids.has(conversationId), account: localWork.get(conversationId) };
    await noteLocalWork(conversationId, accountNow());
    await markActive(conversationId, true);
    for (const wait of [0, ...UNREAD_RETRY_MS]) {
      if (localWork.get(conversationId) === "" || !(unsavedWork.has(conversationId) || listUnsaved)) return;
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      if (!(await saveActive())) return;
    }
    // Nothing started, so the chat is what it was: a sign-out would ask about work that isn't there.
    if (!before.active) ids.delete(conversationId);
    await noteLocalWork(conversationId, before.account);
    // SEND_NOT_SENT: shown as not sent, with "Retry".
    throw new Error("Not sent.");
  };
  let threads: Promise<Record<string, string>> | undefined;
  const threadIndex = () =>
    (threads ??= swept.then(() =>
      readJsonFile(
        threadsFile,
        (value) => plainRecord(value) as Record<string, string> | undefined,
        (): Record<string, string> => ({}),
        options.report,
      ),
    ));
  const noteAgentThread = async (threadId: string, conversationId: string) => {
    const index = await threadIndex();
    if (index[threadId] === conversationId) return;
    index[threadId] = conversationId;
    const snapshot = { ...index };
    saving = saving.then(() => writeJsonFile(threadsFile, snapshot)).catch((error: unknown) => options.report(error));
    await saving;
  };
  type ChatOwner = { owner?: string; not?: Record<string, number> };
  let owners: Promise<Record<string, ChatOwner>> | undefined;
  const ownerIndex = () =>
    (owners ??= swept.then(() =>
      readJsonFile(
        ownersFile,
        (value) => plainRecord(value) as Record<string, ChatOwner> | undefined,
        (): Record<string, ChatOwner> => ({}),
        (error) => reportUnread(ownersFile, error),
        () => (owners = undefined),
      ),
    ));
  const noteChatOwner = async (conversationId: string, next: (current: ChatOwner) => ChatOwner) => {
    const reading = ownerIndex();
    const index = await reading;
    // Unread, it would be replaced by this one alone. The account is asked again.
    if (reading !== owners) return;
    const before = JSON.stringify(index[conversationId] ?? {});
    index[conversationId] = next(index[conversationId] ?? {});
    if (JSON.stringify(index[conversationId]) === before) return;
    const snapshot = { ...index };
    saving = saving.then(() => writeJsonFile(ownersFile, snapshot)).catch((error: unknown) => options.report(error));
    await saving;
  };
  const otherAccountsChat = async (conversationId: string): Promise<boolean> => {
    const account = options.account?.() ?? null;
    if (!account || conversationId.startsWith("local_")) return false;
    const known = (await ownerIndex())[conversationId];
    if (known?.owner !== undefined) return known.owner !== account;
    const saidAt = known?.not?.[account];
    return saidAt !== undefined && Date.now() - saidAt < NOT_OWNER_RECHECK_MS;
  };
  /** This chat is kept in the account that is signed in now. False when nobody can tell yet. */
  const inAccountNow = async (conversationId: string): Promise<boolean> => {
    const account = options.account?.() ?? null;
    if (!account || conversationId.startsWith("local_")) return false;
    return (await ownerIndex())[conversationId]?.owner === account;
  };
  /** Input taken up here that isn't placed in the chat yet. `serial` moves whenever some was. */
  const entering = new Map<string, { open: number; serial: number }>();
  const enteringIn = (conversationId: string) => {
    const entry = entering.get(conversationId) ?? { open: 0, serial: 0 };
    entering.set(conversationId, entry);
    return entry;
  };
  /** Something started in this chat hasn't ended, or what it left to send hasn't gone out. */
  const workUnderWay = async (conversationId: string, chat: Chat): Promise<boolean> => {
    const { tasks, submissions } = await chat.harness.inspect(context);
    if (tasks.length > 0 || submissions.length > 0) return true;
    if ((await chat.agentRecords(context)).some(({ status }) => status === "running" || status === "waiting")) return true;
    return (
      enteringIn(conversationId).open > 0 ||
      chat.agentLog?.hasPendingWork() === true ||
      options.workAccounts?.commandsRunning(conversationId) === true
    );
  };
  /**
   * Whose work it is that starts here now, before it does. What is under way keeps its account until it has ended, and
   * nobody else's input joins it. An account's chat stays that account's; one kept on this computer only goes to whoever
   * writes there next. `expected` is whose input this is, where that came with it. Returns what to call once the input is placed.
   */
  const takeUpWork = async (conversationId: string, chat: Chat, by: "person" | "stella", expected?: string): Promise<() => void> => {
    const notes = options.workAccounts;
    if (!notes) return () => undefined;
    const local = conversationId.startsWith("local_");
    const entry = enteringIn(conversationId);
    for (;;) {
      const signedIn = notes.now();
      const held = notes.of(conversationId);
      const { serial } = entry;
      if (expected !== undefined && signedIn !== null && signedIn !== expected) throw notes.refused();
      const account = signedIn ?? expected ?? null;
      const underWay = held !== undefined && held !== account && (await workUnderWay(conversationId, chat));
      const here = !local && (await inAccountNow(conversationId));
      const others = !local && (await otherAccountsChat(conversationId));
      const owner = local ? undefined : (await ownerIndex())[conversationId]?.owner;
      if (notes.now() !== signedIn || notes.of(conversationId) !== held || entry.serial !== serial) continue;
      if (held !== undefined && account !== null && held !== account && underWay) {
        if (by === "person" || expected !== undefined) throw notes.refused();
      } else if (local) {
        if (!underWay && (held === undefined || by === "person" || expected !== undefined)) notes.note(conversationId, account ?? undefined);
      } else if (account === null) {
        if (held === undefined && owner !== undefined) notes.note(conversationId, owner);
      } else if (held !== account) {
        const first = by === "person" && !others && (held === undefined || notes.claimed(conversationId));
        if (first || here) notes.note(conversationId, account);
      }
      if (account === null) notes.waits(conversationId, true);
      entry.open += 1;
      let placed = false;
      return () => {
        if (placed) return;
        placed = true;
        entry.open -= 1;
        entry.serial += 1;
      };
    }
  };
  /** The next account to sign in gets nothing from a chat where all that was started has ended. */
  const settleWaitingWork = async (conversationId: string, chat: Chat): Promise<void> => {
    if (options.workAccounts?.of(conversationId) !== undefined) return;
    const entry = enteringIn(conversationId);
    const { serial } = entry;
    if (await workUnderWay(conversationId, chat)) return;
    if (entry.open === 0 && entry.serial === serial) options.workAccounts?.waits(conversationId, false);
  };
  /** Another account is signed in than the one this chat's work belongs to. */
  const othersWork = (conversationId: string): boolean => {
    const account = options.workAccounts?.of(conversationId);
    const now = options.workAccounts?.now() ?? null;
    return account !== undefined && now !== null && now !== account;
  };
  /** Asks the account signed in now whether it has this chat, and notes the answer. Undefined when it didn't say, or nothing is stored there yet. */
  const askAccount = async (conversationId: string): Promise<boolean | undefined> => {
    const account = options.account?.() ?? null;
    const journal = account ? options.journal?.(conversationId) : undefined;
    if (!journal || journal.soleWriter) return undefined;
    const inAccount = await journal.start().then(
      ({ empty }) => (empty ? undefined : true),
      (error: unknown) => (isConversationGone(error) ? false : undefined),
    );
    if (account !== (options.account?.() ?? null)) return undefined;
    if (inAccount !== undefined) noteAccountAnswer(conversationId, inAccount, account);
    return inAccount;
  };
  /** Which chats Stella in `from` finds and writes to: its own, and the others of the account signed in now. One kept only on this computer stands alone. */
  const reaches = async (from: string, to: string): Promise<boolean> => {
    if (from === to) return true;
    if (from.startsWith("local_") || to.startsWith("local_")) return false;
    const index = await ownerIndex();
    const owner = index[from]?.owner;
    // Started without a connection, nobody is known to be signed in yet: then the chats of one account still find each other.
    return owner !== undefined && owner === index[to]?.owner && owner === (options.account?.() ?? owner);
  };
  /**
   * An account's chat while someone else is signed in, or nobody: what was under way in it goes on once they are back.
   * A chat kept on this computer only is nobody's: it waits while an account's work in it isn't done, or until someone
   * writes there.
   */
  const waitsForItsAccount = async (conversationId: string): Promise<boolean> => {
    const now = options.signedInAs?.();
    if (conversationId.startsWith("local_")) {
      const account = await localWorkOf(conversationId);
      return account === null || (Boolean(account) && now !== account);
    }
    const owner = (await ownerIndex())[conversationId]?.owner ?? options.workAccounts?.of(conversationId);
    return owner !== undefined && now !== owner;
  };
  /** Chats with work under way that `resumeActive` left for their account. */
  const leftForAccount = new Set<string>();
  /** A window may still follow a chat that was removed. Only its account, signed in again, opens it, and then it stays. */
  const reopenForgotten = async (conversationId: string): Promise<void> => {
    const { gone, left } = await swept;
    const at = [gone, left].find((ids) => ids.includes(conversationId));
    if (!at) return;
    if (!(options.account?.() ?? null) || (await otherAccountsChat(conversationId))) {
      throw new Error("This chat was removed from this computer.");
    }
    if (at === left) {
      // Off the note before its file is opened, or the next start would take it away while it's in use.
      const noted = saving.then(async () =>
        writeForgottenChats(options.dataDir, (await readForgottenChats(options.dataDir)).filter((id) => id !== conversationId)),
      );
      saving = noted.catch((error: unknown) => options.report(error));
      await noted;
    }
    at.splice(at.indexOf(conversationId), 1);
  };
  const noteAccountAnswer = (conversationId: string, inAccount: boolean, account: string | null) => {
    if (!account || account !== (options.account?.() ?? null)) return;
    void noteChatOwner(conversationId, (current) => {
      if (inAccount) return { owner: account };
      const not = Object.fromEntries(
        Object.entries({ ...current.not, [account]: Date.now() }).sort((a, b) => b[1] - a[1]).slice(0, 8),
      );
      return current.owner === account ? { not } : { ...current, not };
    }).catch((error: unknown) => options.report(error));
  };
  const environments = desktopEnvironments(options.workspace, options.shellEnv);
  const brains = new Map<
    string,
    { record: PiBrainRecord | null; host: PiBrainRecord | null; away?: PiChatBrainAway; at: number; failed?: true; gone?: true }
  >();
  const arrivalReads = new Map<string, { record: PiBrainRecord | null; at: number }>();
  const placementArrival = async (conversationId: string): Promise<string | undefined> => {
    if (!options.deviceId) return undefined;
    const here = { host: "device" as const, deviceId: options.deviceId };
    const cached = brains.get(conversationId);
    const read = arrivalReads.get(conversationId);
    let record = cached && !cached.failed ? cached.record : null;
    if (read && (!record || (read.record?.epoch ?? -1) > record.epoch)) record = read.record;
    const brain = options.brain?.(conversationId);
    if (brain && (!record || !samePiBrainHost(record, here)) && (!read || steadyNow() - read.at > 15_000)) {
      try {
        record = await brain.read();
        arrivalReads.set(conversationId, { record, at: steadyNow() });
      } catch {
        // Unreadable now: what was known stands.
      }
    }
    if (!record) return undefined;
    const devices = (await sharedExecutionContext())?.devices ?? [];
    return piBrainArrival(record, here, (deviceId) => devices.find((device) => device.deviceId === deviceId)?.label);
  };
  const otherHost = (record: PiBrainRecord | null) =>
    record && !(record.host === "device" && record.deviceId === options.deviceId) ? record : null;
  const placementOfHost = (host: PiBrainRecord | null, away?: PiChatBrainAway): PiChatBrainResult => {
    const awayField = away ? { away } : {};
    return !host
      ? { here: true, ...awayField }
      : host.host === "cloud"
        ? { here: false, target: { mode: "cloud" }, ...awayField }
        : {
            here: false,
            target: { mode: "device", deviceId: host.deviceId },
            ...(host.label ? { label: host.label } : {}),
            ...awayField,
          };
  };
  const rememberBrain = (
    conversationId: string,
    entry: { record: PiBrainRecord | null; host: PiBrainRecord | null; away?: PiChatBrainAway; failed?: true; gone?: true },
    readAt = steadyNow(),
  ) => {
    const before = brains.get(conversationId);
    brains.set(conversationId, { ...entry, at: readAt });
    const brain = placementOfHost(entry.host, entry.away);
    if (before && JSON.stringify(placementOfHost(before.host, before.away)) === JSON.stringify(brain)) return;
    options.emit({ conversationId, events: [{ type: "brain", brain }] });
  };
  const brainHost = async (conversationId: string): Promise<PiBrainRecord | null> => {
    const known = brains.get(conversationId);
    if (known && steadyNow() - known.at < BRAIN_TTL_MS) return known.host;
    const brain = options.brain?.(conversationId);
    if (!brain) return null;
    let record: PiBrainRecord | null;
    try {
      record = await brain.read();
    } catch (error) {
      rememberBrain(conversationId, {
        record: known?.record ?? null,
        host: null,
        failed: true,
        ...(isConversationGone(error) ? { gone: true as const } : {}),
      });
      return null;
    }
    const { host, away } = await hostOfRecord(conversationId, record);
    rememberBrain(conversationId, { record, host, ...(away ? { away } : {}) });
    return host;
  };
  const awayOf = (
    record: PiBrainRecord | null,
    host: PiBrainRecord | null,
    listed: readonly DeviceDestination[] | undefined,
  ): PiChatBrainAway | undefined => {
    const preferred = listed ? piBrainPreferredDevice(record, listed) : undefined;
    if (!preferred) return undefined;
    const runsThere = host
      ? host.host === "device" && host.deviceId === preferred.deviceId
      : preferred.deviceId === options.deviceId;
    return runsThere ? undefined : { deviceId: preferred.deviceId, ...(preferred.label ? { label: preferred.label } : {}) };
  };
  const fallbackHost = (
    record: PiBrainRecord | null,
    awayId: string,
    listed: readonly DeviceDestination[],
  ): PiBrainRecord | null | undefined => {
    const [next] = rankFallbackDevices(
      listed.filter(
        (device) =>
          device.deviceId !== awayId &&
          (device.deviceId === options.deviceId ||
            (device.online &&
              device.remoteExecutionEnabled &&
              device.availability?.ready === true &&
              device.availability.capabilities.includes("chat-failover"))),
      ),
      options.deviceId,
    );
    if (!next) return undefined;
    if (next.deviceId === options.deviceId) return null;
    return {
      host: "device",
      deviceId: next.deviceId,
      ...(next.label ? { label: next.label } : {}),
      epoch: record?.epoch ?? 0,
      updatedAt: record?.updatedAt ?? 0,
    };
  };
  const hostOfRecord = async (
    conversationId: string,
    record: PiBrainRecord | null,
  ): Promise<{ host: PiBrainRecord | null; away?: PiChatBrainAway }> => {
    let host = otherHost(record);
    const listed =
      host?.host === "device" || options.deviceId
        ? await options.devices?.(conversationId)?.devices().catch(() => undefined)
        : undefined;
    const home = listed ? piBrainReturnsTo(record, listed) : undefined;
    if (home && home.deviceId === options.deviceId) {
      host = null;
    } else if (home && !(host?.host === "device" && host.deviceId === home.deviceId)) {
      host = {
        host: "device",
        deviceId: home.deviceId,
        ...(home.label ? { label: home.label } : {}),
        epoch: record?.epoch ?? 0,
        updatedAt: record?.updatedAt ?? 0,
      };
    } else if (host?.host === "device") {
      const { deviceId } = host;
      const device = listed?.find((entry) => entry.deviceId === deviceId);
      if (listed && !device?.online) host = fallbackHost(record, deviceId, listed) ?? null;
      else if (!host.label && device?.label) host = { ...host, label: device.label };
    } else if (host?.host === "cloud" && record?.failedOver && listed) {
      const fallback = fallbackHost(record, record.failedOver.deviceId, listed);
      if (fallback !== undefined) host = fallback;
    } else if (!record && listed) {
      const picked = piBrainPreferredDevice(record, listed);
      if (picked && picked.deviceId !== options.deviceId) host = fallbackHost(record, picked.deviceId, listed) ?? null;
    }
    const away = awayOf(record, host, listed);
    return { host, ...(away ? { away } : {}) };
  };
  const expireBrain = (conversationId: string) => {
    const known = brains.get(conversationId);
    if (known) brains.set(conversationId, { ...known, at: 0 });
  };
  const recheckBrainHost = async (conversationId: string): Promise<PiBrainRecord | null> => {
    const known = brains.get(conversationId);
    if (known?.gone && steadyNow() - known.at < GONE_RECHECK_MS) return null;
    if (!known || known.failed) {
      expireBrain(conversationId);
      return await brainHost(conversationId);
    }
    const { host, away } = await hostOfRecord(conversationId, known.record);
    rememberBrain(conversationId, { record: known.record, host, ...(away ? { away } : {}) }, known.at);
    return host;
  };
  const failOverHere = async (
    conversationId: string,
    seenEpoch?: number | null,
  ): Promise<Extract<PiChatBrainResult, { here: false }> | null> => {
    const brain = options.brain?.(conversationId);
    if (!brain || !options.deviceId) return null;
    const known = brains.get(conversationId);
    const basis = seenEpoch !== undefined ? seenEpoch : known && !known.failed ? (known.record?.epoch ?? null) : undefined;
    try {
      const record = await brain.set(
        { host: "device", deviceId: options.deviceId },
        { failover: true, ...(basis !== undefined ? { seenEpoch: basis } : {}) },
      );
      if (record.host !== "device" || record.deviceId !== options.deviceId) {
        const held = await hostOfRecord(conversationId, record);
        rememberBrain(conversationId, { record, host: held.host, ...(held.away ? { away: held.away } : {}) });
        console.info(`[pi-chat] ${conversationId} takeover refused: it stays on ${record.host === "device" ? record.deviceId : "the cloud"}.`);
        const placement = placementOfHost(held.host, held.away);
        if (!placement.here) return placement;
        return null;
      }
      const listed = await options.devices?.(conversationId)?.devices().catch(() => undefined);
      const away = awayOf(record, null, listed);
      rememberBrain(conversationId, { record, host: null, ...(away ? { away } : {}) });
      console.info(`[pi-chat] ${conversationId} failed over to this computer from ${record.failedOver?.deviceId ?? "its last computer"}.`);
    } catch (error) {
      expireBrain(conversationId);
      options.report(error);
    }
    return null;
  };
  const brainPlacement = async (conversationId: string): Promise<PiChatBrainResult> => {
    const host = await brainHost(conversationId);
    return placementOfHost(host, brains.get(conversationId)?.away);
  };
  const reportElsewhere = (): Error =>
    Object.assign(new Error("Stella runs on another computer now; the cloud offers this report there."), { code: PI_BRAIN_ELSEWHERE_CODE });

  const noteOnBrain = async (
    conversationId: string,
    requestId: string,
    text: string,
    fromThreadId: string = conversationId,
  ): Promise<boolean> => {
    const host = await brainHost(conversationId);
    if (!host) return false;
    const id = createHash("sha256").update(`${options.deviceId ?? ""}\0${conversationId}\0${requestId}`).digest("hex").slice(0, 48);
    if (host.host === "device" && options.agentThreads) {
      await options.agentThreads.note({ noteId: `note:${id}`, conversationId, fromThreadId, text });
    } else {
      const brain = options.brain?.(conversationId);
      if (!brain) return false;
      if (!(await brain.note(host, { id: `pi-note:${id}`, text }))) return false;
    }
    return true;
  };
  const moveBrain = async (conversationId: string, target: PiChatMoveTarget): Promise<PiChatBrainResult> => {
    const chat = await open(conversationId);
    const placement: StellaPlacement =
      target.mode === "cloud"
        ? { kind: "cloud" }
        : target.mode === "device"
          ? { kind: "device", deviceId: target.deviceId }
          : { kind: "local" };
    const moved = await chat.execution.pinBrain(placement, context);
    if ("error" in moved) throw new Error(moved.error);
    return await brainPlacement(conversationId);
  };
  const elsewhere = (placement: Extract<PiChatBrainResult, { here: false }>) =>
    `Stella for this chat runs ${placement.target.mode === "cloud" ? "in the cloud" : `on ${placement.label ?? placement.target.deviceId}`} now, so this computer does not answer it.`;
  const models = standInModels(
    effectiveContextModels(
      createModels(
        options.credentials
          ? { credentials: stellaCredentialStore(options.credentials), authContext: storeOnlyAuthContext }
          : {},
      ),
    ),
    [CLAUDE_CODE_PROVIDER_ID, ANTIGRAVITY_CLI_PROVIDER_ID],
  );
  const renewChatGptKey = async (refused: string) =>
    await options.credentials?.oauthToken(CHATGPT_PROVIDER_ID, {
      forceRefresh: true, refusedFingerprint: await chatGptAccessFingerprint(refused),
    });
  const byok = byokModels(models, options.resolveDirectModel, {
    renewKey: renewChatGptKey,
    signInProblem: () => {
      const signIn = options.chatGptSignIn?.();
      return signIn === "ended"
        ? CHATGPT_SIGN_IN_ENDED_ERROR
        : signIn === "signed_in"
          ? CHATGPT_RENEWAL_FAILED_ERROR
          : undefined;
    },
  });
  const usageLimitPauses = new Map<string, UsageLimitPauses>();
  const pausesOf = (conversationId: string) => {
    let pauses = usageLimitPauses.get(conversationId);
    if (!pauses) usageLimitPauses.set(conversationId, (pauses = emptyUsageLimitPauses()));
    return pauses;
  };
  const usageLimitEvent = (conversationId: string): PiChatEvent | undefined => {
    const pauses = usageLimitPauses.get(conversationId);
    if (!pauses) return undefined;
    dropStaleUsageLimitPauses(pauses);
    const paused = summarizeUsageLimitPauses(pauses);
    if (!paused) return undefined;
    return {
      type: "engine_status",
      state: "usage-limit",
      text: "Paused by the Claude usage limit.",
      ...(paused.until !== undefined ? { until: paused.until } : {}),
      paused,
    };
  };
  const emitUsageLimit = (conversationId: string, ended?: { text: string; resumed: boolean }, here?: true) => {
    const held = usageLimitEvent(conversationId);
    const event: PiChatEvent | undefined =
      (held && here && held.type === "engine_status" && held.state === "usage-limit" ? { ...held, here } : held) ??
      (ended ? { type: "engine_status", state: "usage-limit-end", text: ended.text, resumed: ended.resumed } : undefined);
    if (event) options.emit({ conversationId, events: [event] });
    publishReplyHold(conversationId);
  };
  const holdSerial = new Map<string, number>();
  const startedAt = Date.now();
  const ownResumes = new Set<string>();
  const recordUsageLimit = (
    conversationId: string,
    note: { key: string; state: "held" | "resumed"; until?: number; monthly?: true; offer?: UsageLimitOffer },
  ) => {
    if (conversationId.startsWith("local_") || !options.usageLimits) return;
    const serialKey = `${conversationId}\0${note.key}`;
    const serial = note.state === "held" ? (holdSerial.get(serialKey) ?? 0) + 1 : (holdSerial.get(serialKey) ?? 0);
    holdSerial.set(serialKey, serial);
    const holdId = createHash("sha256")
      .update(`${conversationId}\0${note.key}\0${serial}\0${process.pid}\0${startedAt}`)
      .digest("hex")
      .slice(0, 40);
    void options.usageLimits
      .note({
        conversationId,
        holdId,
        state: note.state,
        ...(note.key ? { threadId: note.key } : {}),
        ...(note.until !== undefined ? { until: note.until } : {}),
        ...(note.monthly ? { monthly: true } : {}),
        ...(note.offer ? { offer: note.offer } : {}),
      })
      .catch((error: unknown) => options.report(error));
  };
  const subagentThreads = new Set<string>();
  const heldThreads = new Set<string>();
  const heldRepliesHere = new Map<string, { until?: number; monthly?: true }>();
  const noteUsageLimit = (
    conversationId: string,
    threadId: string | undefined,
    status: Extract<ClaudeCodeStatus, { state: "usage-limit" | "usage-limit-end" }>,
  ) => {
    const fresh = status.state === "usage-limit" && !(threadId ? heldThreads.has(threadId) : heldRepliesHere.has(conversationId));
    if (threadId) {
      if (status.state === "usage-limit") heldThreads.add(threadId);
      else heldThreads.delete(threadId);
      if (subagentThreads.has(threadId)) return;
    } else if (status.state === "usage-limit") {
      heldRepliesHere.set(conversationId, {
        ...(status.until !== undefined ? { until: status.until } : {}),
        ...(status.monthly ? { monthly: true as const } : {}),
      });
    } else if (heldRepliesHere.delete(conversationId)) {
      publishReplyHold(conversationId);
    }
    const pauses = pausesOf(conversationId);
    const key = threadId ?? "";
    if (status.state === "usage-limit") {
      applyUsageLimitCard(
        pauses,
        {
          type: "usage-limit",
          state: "held",
          ...(threadId ? { threadId } : {}),
          ...(status.until !== undefined ? { until: status.until } : {}),
          ...(status.monthly ? { monthly: true as const } : {}),
          ...(status.offer ? { offer: status.offer } : {}),
          ...(options.deviceId ? { deviceId: options.deviceId } : {}),
        },
        serverNow(),
      );
      recordUsageLimit(conversationId, {
        key,
        state: "held",
        ...(status.until !== undefined ? { until: status.until } : {}),
        ...(status.monthly ? { monthly: true as const } : {}),
        ...(status.offer ? { offer: status.offer } : {}),
      });
      emitUsageLimit(conversationId, undefined, fresh ? true : undefined);
      return;
    }
    if (!pauses.held.has(key)) return;
    applyUsageLimitCard(pauses, { type: "usage-limit", state: "resumed", ...(threadId ? { threadId } : {}) }, serverNow());
    recordUsageLimit(conversationId, { key, state: "resumed" });
    if (pauses.held.size > 0) {
      emitUsageLimit(conversationId);
      return;
    }
    emitUsageLimit(conversationId, { text: status.text, resumed: status.resumed });
  };
  const noteCloudUsageLimit = (conversationId: string, card: ClaudeUsageLimitCard, at: number) => {
    if (!card.resume && card.deviceId && card.deviceId === options.deviceId) return;
    const pauses = pausesOf(conversationId);
    const before = pauses.held.size;
    if (card.resume) {
      if (card.requestId && ownResumes.has(card.requestId)) return;
      if (serverNow() - at < USAGE_LIMIT_PAUSE_STALE_MS) {
        for (const engine of cliEngines) engine.wakeUsageLimitHolds(conversationId, card.switch ? "switch" : undefined);
      }
    }
    applyUsageLimitCard(pauses, card, at);
    if (pauses.held.size > 0 || before > 0 || card.resume) {
      emitUsageLimit(conversationId, { text: USAGE_LIMIT_RESUMED_TITLE, resumed: serverNow() - at < USAGE_LIMIT_PAUSE_STALE_MS });
    }
  };
  const resumeUsageLimit = async (conversationId: string, choice?: UsageLimitChoice): Promise<{ woken: number; cloud: number }> => {
    const woken = cliEngines.reduce((sum, engine) => sum + engine.wakeUsageLimitHolds(conversationId, choice), 0);
    const pauses = pausesOf(conversationId);
    const now = serverNow();
    applyUsageLimitCard(pauses, { type: "usage-limit", state: "resumed", resume: true }, now);
    emitUsageLimit(conversationId, { text: USAGE_LIMIT_RESUMED_TITLE, resumed: true });
    let cloud = 0;
    if (!conversationId.startsWith("local_") && options.usageLimits) {
      const requestId = randomUUID();
      ownResumes.add(requestId);
      cloud = (await options.usageLimits.resume({ conversationId, requestId, ...(choice === "switch" ? { switch: true as const } : {}) })).cloud;
    }
    return { woken, cloud };
  };
  const loginHolds = new Map<string, Map<string, { text: string; email?: string; cause?: "keychain"; threadId?: string }>>();
  const replyLoginHold = (conversationId: string) =>
    [...(loginHolds.get(conversationId)?.values() ?? [])].find((hold) => !hold.threadId);
  // A watch must clear a notice left over from before detaching, even if only helpers are waiting now.
  const loginHoldEvent = (conversationId: string, ended?: { text: string; resumed: boolean }): PiChatEvent => {
    const first = replyLoginHold(conversationId);
    return first
      ? {
          type: "engine_status",
          state: "login-required",
          text: first.text,
          ...(first.email ? { email: first.email } : {}),
          ...(first.cause ? { cause: first.cause } : {}),
        }
      : { type: "engine_status", state: "login-required-end", text: ended?.text ?? "", resumed: ended?.resumed ?? false };
  };
  const loginHeldSince = new Map<string, Map<string, number>>();
  const loginEpisodes = new Map<
    string,
    {
      since: number;
      note?: ReturnType<typeof setTimeout>;
      noted?: true;
      end?: ReturnType<typeof setTimeout>;
      back?: ReturnType<typeof setTimeout>;
    }
  >();
  const signInAlert: { timer?: ReturnType<typeof setTimeout>; sent?: true } = {};
  const sendSignInAlert = () => {
    signInAlert.timer = undefined;
    if (signInAlert.sent || !options.signInAlert) return;
    if (loginHeldSince.size === 0) return;
    const signInWouldHelp = [...loginHolds.values()].some((holds) =>
      [...holds.values()].some((hold) => hold.cause === undefined),
    );
    if (!signInWouldHelp) return;
    let tasks = 0;
    let reply = false;
    for (const [conversationId, held] of loginHeldSince) {
      if (othersWork(conversationId)) continue;
      for (const threadId of held.keys()) {
        if (threadId === "") reply = true;
        else tasks += 1;
      }
    }
    if (tasks === 0 && !reply) {
      armSignInAlert(5 * 60_000);
      return;
    }
    signInAlert.sent = true;
    console.info(`[desktop-chats] claude sign-in alert ${JSON.stringify({ tasks, reply })}`);
    void options
      .signInAlert({ provider: "claude", state: "held", computer: options.computerName ?? "", tasks, reply })
      .catch((error: unknown) => {
        signInAlert.sent = undefined;
        options.report(error);
        armSignInAlert(5 * 60_000);
      });
  };
  const armSignInAlert = (after: number) => {
    if (signInAlert.timer || signInAlert.sent || !options.signInAlert) return;
    signInAlert.timer = setTimeout(sendSignInAlert, after);
    signInAlert.timer.unref?.();
  };
  const endSignInAlert = () => {
    if (loginEpisodes.size > 0) return;
    clearTimeout(signInAlert.timer);
    signInAlert.timer = undefined;
    if (!options.signInAlert) return;
    signInAlert.sent = undefined;
    console.info("[desktop-chats] claude sign-in alert cleared");
    void options
      .signInAlert({ provider: "claude", state: "cleared", computer: options.computerName ?? "", tasks: 0, reply: false })
      .catch((error: unknown) => options.report(error));
  };
  const claudeSignInHeld = (conversationId: string, threadId: string): boolean =>
    loginHeldSince.get(conversationId)?.has(threadId) ?? false;
  const noteLoginHold = (
    conversationId: string,
    key: string,
    status: Extract<ClaudeCodeStatus, { state: "login-required" | "login-required-end" }>,
    threadId?: string,
  ) => {
    let holds = loginHolds.get(conversationId);
    let held = loginHeldSince.get(conversationId);
    if (status.state === "login-required") {
      engineOkAt.delete(CLAUDE_CODE_PROVIDER_ID);
      if (!holds) loginHolds.set(conversationId, (holds = new Map()));
      holds.set(key, {
        text: status.text,
        ...(status.email ? { email: status.email } : {}),
        ...(status.cause ? { cause: status.cause } : {}),
        threadId,
      });
      if (!held) loginHeldSince.set(conversationId, (held = new Map()));
      let episode = loginEpisodes.get(conversationId);
      if (!episode) loginEpisodes.set(conversationId, (episode = { since: Date.now() }));
      clearTimeout(episode.end);
      clearTimeout(episode.back);
      episode.end = undefined;
      episode.back = undefined;
      if (!held.has(threadId ?? "")) held.set(threadId ?? "", episode.since);
      if (!episode.note) {
        episode.note = setTimeout(() => {
          void sendClaudeSignInNote(conversationId).catch((error: unknown) => options.report(error));
        }, CLAUDE_SIGN_IN_NOTE_AFTER_MS);
        episode.note.unref?.();
      }
      armSignInAlert(CLAUDE_SIGN_IN_ALERT_AFTER_MS);
    } else {
      holds?.delete(key);
      if (holds?.size === 0) loginHolds.delete(conversationId);
      if (![...(holds?.values() ?? [])].some((hold) => hold.threadId === threadId)) held?.delete(threadId ?? "");
      if (held?.size === 0) loginHeldSince.delete(conversationId);
      const episode = loginEpisodes.get(conversationId);
      if (episode?.noted && status.resumed && !loginHeldSince.has(conversationId) && !episode.back) {
        episode.back = setTimeout(() => {
          if (loginHeldSince.has(conversationId)) return;
          clearTimeout(episode.end);
          loginEpisodes.delete(conversationId);
          endSignInAlert();
          void sendClaudeSignInBackNote(conversationId, episode.since).catch((error: unknown) => options.report(error));
        }, CLAUDE_SIGN_IN_BACK_AFTER_MS);
        episode.back.unref?.();
      }
      if (episode && !loginHeldSince.has(conversationId) && !episode.end) {
        episode.end = setTimeout(() => {
          clearTimeout(episode.note);
          loginEpisodes.delete(conversationId);
          endSignInAlert();
        }, CLAUDE_SIGN_IN_EPISODE_GRACE_MS);
        episode.end.unref?.();
      }
    }
    if (threadId) return;
    publishReplyHold(conversationId);
    const event = loginHoldEvent(conversationId, status.state === "login-required-end" ? status : undefined);
    void chats
      .get(conversationId)
      ?.then((chat) => {
        if (chat.watchers > 0) options.emit({ conversationId, events: [event] });
      })
      .catch(() => undefined);
  };
  const replyHold = (conversationId: string): TurnHold | null => {
    const computer = options.computerName?.trim() ? { computer: options.computerName.trim() } : {};
    const signIn = replyLoginHold(conversationId);
    if (signIn) return { reason: "sign-in", provider: "claude", ...computer, ...(signIn.cause ? { cause: signIn.cause } : {}) };
    const paused = heldRepliesHere.get(conversationId);
    if (paused) {
      return {
        reason: "usage-limit",
        ...(paused.until !== undefined ? { until: paused.until } : {}),
        ...(paused.monthly ? { monthly: true as const } : {}),
        ...computer,
      };
    }
    return null;
  };
  const publishReplyHold = (conversationId: string) => {
    void chats
      .get(conversationId)
      ?.then((chat) => chat.mirror?.hold(replyHold(conversationId)))
      .catch(() => undefined);
  };
  const usageLimitPaused = (conversationId: string, threadId: string): boolean =>
    heldThreads.has(threadId) || (usageLimitPauses.get(conversationId)?.held.has(threadId) ?? false);
  const claudeCodeEngine = options.claudeCodeEngine;
  const antigravityCliEngine = options.antigravityCliEngine;
  const taskTeardowns = new Map<string, Promise<number>>();
  const liveRuns = new Map<string, Set<string>>();
  const runStarted = (threadId: string, runKey: string) => {
    const runs = liveRuns.get(threadId) ?? new Set<string>();
    runs.add(runKey);
    liveRuns.set(threadId, runs);
  };
  const runEnded = (threadId: string, runKey: string) => {
    const runs = liveRuns.get(threadId);
    runs?.delete(runKey);
    if (runs?.size === 0) liveRuns.delete(threadId);
  };
  const teardownSettled = async (threadId: string | undefined) => {
    if (threadId) await taskTeardowns.get(threadId)?.catch(() => 0);
  };
  const endTaskHere = (conversationId: string, threadId: string, why: "ended" | "stopped"): Promise<number> => {
    const before = taskTeardowns.get(threadId);
    const teardown = (async () => {
      await before?.catch(() => 0);
      if (why === "ended" && (liveRuns.get(threadId)?.size ?? 0) > 0) return 0;
      for (const engine of cliEngines) {
        if (why === "stopped") engine.stop(conversationId, threadId);
        else engine.release(conversationId, threadId);
      }
      const shells = (await options.endAgentShells?.(threadId).catch(() => 0)) ?? 0;
      const runtimes = (await options.endAgentCodeRuntime?.(threadId).catch(() => 0)) ?? 0;
      const processes = await endTaskProcesses({ owner: threadId, stellaDataDir: options.dataDir }).catch(() => 0);
      if (shells + runtimes + processes > 0) {
        console.info("[agents] a task's end closed what it left running", { threadId, why, shells, runtimes, processes });
      }
      return shells + runtimes + processes;
    })().finally(() => {
      if (taskTeardowns.get(threadId) === teardown) taskTeardowns.delete(threadId);
    });
    taskTeardowns.set(threadId, teardown);
    return teardown;
  };
  const cliEngines: ClaudeCodeEngine[] = [claudeCodeEngine, antigravityCliEngine].filter(
    (engine): engine is ClaudeCodeEngine => engine !== undefined,
  );
  const engineOkAt = new Map<string, number>();
  const cliEngineOf = (provider: string | undefined): ClaudeCodeEngine | undefined =>
    provider === CLAUDE_CODE_PROVIDER_ID ? claudeCodeEngine : provider === ANTIGRAVITY_CLI_PROVIDER_ID ? antigravityCliEngine : undefined;
  for (const [engineName, cliEngine] of [
    ["claude-code", claudeCodeEngine],
    ["antigravity", antigravityCliEngine],
  ] as const) {
    if (!cliEngine) continue;
    models.setProvider(cliEngine.provider());
    cliEngine.onProviderChange((provider) => {
      engineOkAt.delete(provider.id);
      models.setProvider(provider);
    });
    cliEngine.onStatus((session, status) => {
      if (status.state === "usage-limit" || status.state === "usage-limit-end") {
        noteUsageLimit(session.conversationId, session.threadId, status);
        return;
      }
      if (status.state === "login-required" || status.state === "login-required-end") {
        noteLoginHold(session.conversationId, session.sessionKey, status, session.threadId);
        return;
      }
      if (session.threadId) return;
      void chats
        .get(session.conversationId)
        ?.then((chat) => {
          if (chat.watchers === 0) return;
          options.emit({
            conversationId: session.conversationId,
            events: [{ type: "engine_status", state: status.state, text: status.text }],
          });
        })
        .catch(() => undefined);
    });
    cliEngine.onCompaction((session, compaction, conversationId) => {
      void (async () => {
        const chat = await ready(session.conversationId);
        const conversation = session.threadId ? await chat.harness.conversation(conversationId, context) : chat.root;
        if (!conversation) return;
        await recordEngineCompaction(chat.harness, conversation, { ...compaction, engine: engineName }, context);
      })().catch((error: unknown) => options.report(error));
    });
    cliEngine.onBackgroundWake((session, wake) => {
      const threadId = session.threadId;
      if (!threadId) return;
      void (async () => {
        const chat = await ready(session.conversationId);
        if (!(await chat.agentStanding(threadId, context))) return;
        await chat.messageAgent({ key: `${engineName}-wake:${wake.key}`, threadId, message: wake.text, fromOrchestrator: true, wake: true }, context);
      })().catch((error: unknown) => options.report(error));
    });
  }
  let gateway: Promise<{ access: StellaGatewayAccess; gatewayOrigin: string }> | undefined;
  const specsByAlias = new Map<string, Promise<StellaModelSpec[]>>();

  /** A chat's work asks its models only with its own account's sign-in. */
  const ownSignIn = (token: string | undefined): string | undefined => {
    if (options.workAccounts?.others(token)) throw options.workAccounts.refused();
    return token;
  };
  const modelsForWorkOf = (conversationId: string, all: typeof models): typeof models =>
    new Proxy(all, {
      get(target, key, receiver) {
        const value = Reflect.get(target, key, receiver);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          const call = () => value.apply(target, args);
          return options.workAccounts ? options.workAccounts.run(conversationId, call) : call();
        };
      },
    });

  const ensureGateway = () =>
    (gateway ??= (async () => {
      if (standInActive()) return { access: standInGatewayAccess(), gatewayOrigin: STAND_IN_GATEWAY_ORIGIN };
      const site = options.siteAuth() ?? options.trialSite?.() ?? null;
      if (!site) {
        throw new Error(
          "Stella models need a Stella account. Sign in to use them, or choose Claude Code, ChatGPT, an API key or a local model.",
        );
      }
      const baseUrl = site.baseUrl.replace(/\/+$/, "");
      const catalog = (await (
        await fetchWithDeadline(fetch, `${baseUrl}/api/stella/models`, {}, {
          label: "Loading Stella's model catalog",
          timeoutMs: REQUEST_BUDGET_MS.lookup,
        })
      ).json()) as { gateway?: { origin?: string } };
      const gatewayOrigin = catalog.gateway?.origin;
      if (!gatewayOrigin) throw new Error("Stella's model catalog names no gateway.");
      const access = desktopGatewayAccess({
        gatewayOrigin,
        getAuthToken: () => ownSignIn(options.siteAuth()?.authToken),
        ...(options.refreshAuthToken
          ? { refreshAuthToken: async () => ownSignIn((await options.refreshAuthToken?.()) ?? undefined) }
          : {}),
        getDeviceSigner: options.getDeviceSigner,
        trialBackendUrl: () => (options.siteAuth() ? null : (options.trialSite?.()?.baseUrl ?? null)),
        signInMissing: () => !options.siteAuth() && Boolean(options.signedInAs?.()),
      });
      return { access, gatewayOrigin };
    })().catch((error: unknown) => {
      gateway = undefined;
      throw error;
    }));

  const ensureProvider = async (alias: string = STELLA_DEFAULT_ALIAS): Promise<void> => {
    const { access, gatewayOrigin } = await ensureGateway();
    const known = specsByAlias.get(alias);
    if (known) {
      await known;
      return;
    }
    const pending = resolveStellaModels(access, gatewayOrigin, alias, ["orchestrator", "general"]);
    specsByAlias.set(alias, pending);
    try {
      await pending;
    } catch (error) {
      specsByAlias.delete(alias);
      throw error;
    }
    const all = await Promise.all([...specsByAlias.values()].map((specs) => specs.catch(() => [])));
    models.setProvider(stellaProvider({ access, models: all.flat() }));
  };

  const hasOwnKey = async (provider: string, modelId: string): Promise<boolean> => {
    const stored =
      (await options.credentials?.apiKey(provider))?.trim() || (await options.credentials?.oauthToken(provider))?.trim();
    if (stored) return true;
    const route = options.resolveDirectModel?.(`${provider}/${modelId}`);
    if (!route || "error" in route) return false;
    return route.credentialless === true || Boolean((await route.getApiKey())?.trim());
  };

  const chatGptCredentialKind = async (): Promise<"plan" | "api-key" | undefined> => {
    if ((await options.credentials?.apiKey(CHATGPT_PROVIDER_ID))?.trim()) return "api-key";
    return (await options.credentials?.oauthToken(CHATGPT_PROVIDER_ID).catch(() => null))?.trim() ? "plan" : undefined;
  };

  let chatGptListed: { token: string; models: Promise<readonly { id: string }[]> } | undefined;
  const chatGptModelFor = async (modelId: string): Promise<string> => {
    if (standInActive()) return modelId;
    const token = (await options.credentials?.oauthToken(CHATGPT_PROVIDER_ID).catch(() => null))?.trim();
    if (!token) return modelId;
    if (chatGptListed?.token !== token) {
      const listWith = async (access: string) =>
        await (await import("@stella/contracts/chatgpt-siwc-flows")).listChatGptModels(access, {
          signal: AbortSignal.timeout(10_000),
        });
      const models = listWith(token)
        .catch(async (error: unknown) => {
          const { status, code, message } = (error ?? {}) as { status?: unknown; code?: unknown; message?: unknown };
          const ranOut = status === 400 && code === "api_error" && message === "Bad Request";
          if (status !== 401 && !ranOut) throw error;
          const renewed = (await renewChatGptKey(token).catch(() => null))?.trim();
          if (!renewed || renewed === token) throw error;
          return await listWith(renewed);
        })
        .catch((error: unknown) => {
          console.warn("[pi-chat] Couldn't read the ChatGPT account's models.", error instanceof Error ? error.message : error);
          return [];
        });
      chatGptListed = { token, models };
      void models.then((listed) => {
        if (!listed.length && chatGptListed?.models === models) chatGptListed = undefined;
      });
    }
    const fitted = fitChatGptModel(modelId, await chatGptListed.models);
    if (fitted !== modelId) {
      console.info("[pi-chat] The picked ChatGPT model isn't on this account's plan; another one answers.", {
        picked: modelId,
        fitted,
      });
    }
    return fitted;
  };

  let accountByokModule: Promise<typeof import("../provider/account-byok.ts")> | undefined;
  const loadAccountByok = () => (accountByokModule ??= import("../provider/account-byok.ts"));
  const accountModels = new Map<string, Model<Api>[]>();
  const ensureAccountModel = async (provider: string, modelId: string): Promise<ModelRef> => {
    const [{ access, gatewayOrigin }, { accountByokProvider, accountProviderModel }] = await Promise.all([
      ensureGateway(),
      loadAccountByok(),
    ]);
    const model = accountProviderModel(provider, modelId, options.listedModel?.(provider, modelId));
    if (!model) throw new Error(`${provider}/${modelId} isn't a model Stella can run on your account's key.`);
    const entries = accountModels.get(provider) ?? [];
    if (!entries.some((entry) => entry.id === model.id)) {
      entries.push(model);
      accountModels.set(provider, entries);
      models.setProvider(
        accountByokProvider({
          providerId: provider,
          registryId: accountRegistryId(provider),
          models: entries,
          transport: { gatewayOrigin, fetch: (request) => access.fetch(request) },
        }),
      );
    }
    return { provider: accountRegistryId(provider), modelId: model.id };
  };

  const modelOfPick = async (pick: ModelPick | undefined, agentType: "orchestrator" | "general", fastMode = false): Promise<ModelRef> => {
    if (!pick || pick.kind === "stella") {
      const alias = pick?.alias ?? STELLA_DEFAULT_ALIAS;
      await ensureProvider(alias);
      return stellaModelRef(agentType, alias);
    }
    if (pick.kind === "engine") {
      const engine = cliEngineOf(pick.engine);
      if (!engine) throw new Error(`${pick.engine} doesn't run on this computer.`);
      const claudeFast = fastMode && pick.engine === CLAUDE_CODE_PROVIDER_ID;
      if (claudeFast && !supportsClaudeFastMode(pick.modelId) && agentType === "general") {
        throw new Error("Claude Code fast mode requires Opus or Fable, e.g. claude-code/opus:high:fast.");
      }
      return engine.ensureModel(fastModeModel(pick.modelId, claudeFast && supportsClaudeFastMode(pick.modelId)));
    }
    if (pick.kind === "direct" && isAccountProviderId(pick.provider) && !(await hasOwnKey(pick.provider, pick.modelId))) {
      return await ensureAccountModel(pick.provider, pick.modelId);
    }
    const ref = await byok.ensure(
      pick.kind === "direct" && pick.provider === CHATGPT_PROVIDER_ID
        ? { ...pick, modelId: fastModeModel(await chatGptModelFor(pick.modelId), fastMode) }
        : pick,
    );
    if ("error" in ref) throw new Error(ref.error);
    return ref;
  };

  const engineProblem = async (engine: string): Promise<string | undefined> => {
    if (!cliEngineOf(engine)) return `${engine} doesn't run on this computer.`;
    const okAt = engineOkAt.get(engine);
    if (okAt !== undefined && steadyNow() - okAt < ENGINE_OK_TTL_MS) return undefined;
    const check =
      engine === ANTIGRAVITY_CLI_PROVIDER_ID
        ? options.antigravityCliProblem
        : engine === CLAUDE_CODE_PROVIDER_ID
          ? options.claudeCodeProblem
          : undefined;
    const problem = await check?.().catch(() => undefined);
    if (problem === undefined) engineOkAt.set(engine, steadyNow());
    else engineOkAt.delete(engine);
    return problem;
  };

  const chatGptUnavailable = async (pick: ModelPick | undefined): Promise<boolean> =>
    pick?.kind === "direct" &&
    pick.provider === CHATGPT_PROVIDER_ID &&
    !standInActive() &&
    !(await hasOwnKey(pick.provider, pick.modelId));

  const pickProblem = async (pick: ModelPick | undefined): Promise<string | undefined> => {
    if (pick?.kind === "engine") return await engineProblem(pick.engine);
    if (await chatGptUnavailable(pick)) {
      return "This computer isn't signed in to ChatGPT.";
    }
    return undefined;
  };

  const STAND_INS: readonly ModelPick[] = [
    { kind: "engine", engine: CLAUDE_CODE_PROVIDER_ID, modelId: "opus" },
    { kind: "direct", provider: CHATGPT_PROVIDER_ID, modelId: DEFAULT_CODEX_MODEL },
    { kind: "engine", engine: ANTIGRAVITY_CLI_PROVIDER_ID, modelId: "default" },
    { kind: "stella", alias: STELLA_DEFAULT_ALIAS },
  ];

  const pickedModel = async (): Promise<ModelRef> => {
    const pick = parseModelPick(options.stellaModel?.());
    const problem = await pickProblem(pick);
    const provider = pick?.kind === "engine" ? pick.engine : pick?.kind === "direct" ? pick.provider : undefined;
    const fastMode = provider !== undefined && options.fastMode?.(provider);
    if (!problem) return await modelOfPick(pick, "orchestrator", fastMode);
    if (pick?.kind === "direct" && pick.provider === CHATGPT_PROVIDER_ID && !standInActive()) {
      const signIn = options.chatGptSignIn?.();
      if (signIn === "ended" || signIn === "signed_in") return await modelOfPick(pick, "orchestrator", fastMode);
    }
    for (const standIn of STAND_INS) {
      if (await pickProblem(standIn)) continue;
      console.info("[pi-chat] The picked model can't run on this computer; another one answers here.", {
        picked: options.stellaModel?.(),
        problem,
        standIn,
      });
      return await modelOfPick(standIn, "orchestrator");
    }
    return await modelOfPick(pick, "orchestrator", fastMode);
  };

  const ownPlanModel = async (): Promise<{ model: ModelRef; thinkingLevel: ModelThinkingLevel } | { refused: string }> => {
    const picked = parseModelPick(options.stellaModel?.());
    const ownPlan =
      picked?.kind === "engine" ||
      (picked?.kind === "direct" && picked.provider === CHATGPT_PROVIDER_ID && (await chatGptCredentialKind()) !== "api-key");
    if (!picked || !ownPlan) return { refused: "Stella isn't on the user's own Claude, ChatGPT or Gemini plan on this computer." };
    const pick =
      picked.kind === "engine"
        ? { ...picked, modelId: UPKEEP_MODELS[picked.engine] ?? picked.modelId }
        : picked.kind === "direct"
          ? { ...picked, modelId: UPKEEP_MODELS[picked.provider] ?? picked.modelId }
          : picked;
    const problem = await pickProblem(pick);
    if (problem) return { refused: problem };
    return { model: await modelOfPick(pick, "general"), thinkingLevel: UPKEEP_REASONING };
  };

  const TOP_TIER_PICKS: Readonly<Record<TopTierPlan, ModelPick>> = {
    "claude-max": { kind: "engine", engine: CLAUDE_CODE_PROVIDER_ID, modelId: UPKEEP_MODELS["claude-code"] ?? "opus" },
    chatgpt: { kind: "direct", provider: CHATGPT_PROVIDER_ID, modelId: ALWAYS_ON_CHATGPT_MODELS[0] ?? DEFAULT_CODEX_MODEL },
    "google-ai-ultra": { kind: "engine", engine: ANTIGRAVITY_CLI_PROVIDER_ID, modelId: UPKEEP_MODELS.antigravity ?? "default" },
  };

  const topTierModel = async (): Promise<{ model: ModelRef; thinkingLevel: ModelThinkingLevel } | { refused: string }> => {
    const plans = (await options.topTierPlans?.().catch(() => [])) ?? [];
    const picked = parseModelPick(options.stellaModel?.());
    const pickedPlan = ALWAYS_ON_PLAN_ORDER.find((plan) => {
      const pick = TOP_TIER_PICKS[plan];
      return pick.kind === "engine"
        ? picked?.kind === "engine" && picked.engine === pick.engine
        : picked?.kind === "direct" && pick.kind === "direct" && picked.provider === pick.provider;
    });
    const ordered = [...plans].sort((a, b) => Number(b === pickedPlan) - Number(a === pickedPlan));
    const problems: string[] = [];
    for (const plan of ordered) {
      const pick = TOP_TIER_PICKS[plan];
      if (pick.kind === "direct" && (await chatGptCredentialKind()) === "api-key") {
        problems.push(`${TOP_TIER_PLAN_NAMES[plan]}: this computer runs ChatGPT on an API key`);
        continue;
      }
      const problem = await pickProblem(pick);
      if (problem) {
        problems.push(`${TOP_TIER_PLAN_NAMES[plan]}: ${problem}`);
        continue;
      }
      if (pick.kind === "direct" && pick.provider === CHATGPT_PROVIDER_ID) {
        await chatGptModelFor(pick.modelId);
        const listed = (await chatGptListed?.models) ?? [];
        const modelId = listed.length ? alwaysOnChatGptModel(listed, chatGptModelsOutOfUsage()) : pick.modelId;
        if (!modelId) {
          problems.push(`${TOP_TIER_PLAN_NAMES[plan]}: every Always-on model on this plan is out of usage for now`);
          continue;
        }
        return { model: await modelOfPick({ ...pick, modelId }, "general"), thinkingLevel: UPKEEP_REASONING };
      }
      return { model: await modelOfPick(pick, "general"), thinkingLevel: UPKEEP_REASONING };
    }
    return {
      refused: problems.length
        ? `No top-tier plan can run here (${problems.join("; ")}).`
        : "This computer has no Claude Max, paid ChatGPT or Google AI Ultra plan signed in to Stella.",
    };
  };

  const agentModel = async (
    conversationId: string,
    requested: string,
    placement?: StellaPlacement,
  ): Promise<AgentModelChoice> => {
    if (placement) return { there: true };
    const speed = splitPlanSpeed(requested.trim());
    const effort = /^(.+):(low|medium|high|xhigh|max)$/.exec(speed.reference);
    const reference = (effort?.[1] ?? speed.reference).trim();
    if (speed.fastMode && reference.includes(":")) throw new Error("Append :fast once, after the reasoning effort.");
    const stellaDefault = reference.toLowerCase() === "stella";
    const pick = stellaDefault ? undefined : parseModelPick(reference);
    if (!pick && !stellaDefault) {
      throw new Error(
        `"${requested}" isn't a model agents run on here. Name a Stella model ("stella/<model>"), a model on your own key or plan ("<provider>/<model>", such as "codex/<model>"), or Claude Code ("claude-code" or "claude-code/<model>").`,
      );
    }
    if (await chatGptUnavailable(pick)) {
      throw new Error(
        `"${reference}" runs on your ChatGPT plan, and this computer isn't signed in to ChatGPT. Sign in with ChatGPT in the Account menu on this computer, or pick another model.`,
      );
    }
    if (pick?.kind === "engine" && pick.engine === ANTIGRAVITY_CLI_PROVIDER_ID) {
      const problem = await options.antigravityCliProblem?.().catch(() => undefined);
      if (problem) {
        throw new Error(
          `"${reference}" runs on your Google Antigravity plan and can't run here yet: ${problem} Pick another model, or ask the user to sign in.`,
        );
      }
    }
    const model = await modelOfPick(pick, "general", speed.fastMode);
    const thinkingLevel = (effort?.[2] as ModelThinkingLevel | undefined) ?? options.thinkingLevel?.();
    return { runsOn: { model, ...(thinkingLevel ? { thinkingLevel } : {}) } };
  };

  const pickStellaModel = async (conversationId: string, requested: string): Promise<{ label: string }> => {
    const setStellaModel = options.setStellaModel;
    if (!setStellaModel) throw new Error("This computer can't change Stella's model from here; the user picks it in the app.");
    const choice = await agentModel(conversationId, requested);
    const runsOn = "runsOn" in choice ? choice.runsOn : undefined;
    if (!runsOn?.model) throw new Error(`"${requested}" can't run this conversation here.`);
    if (onClaudeCode(runsOn.model)) {
      const problem = await options.claudeCodeProblem?.().catch(() => undefined);
      if (problem) throw new Error(`${problem} Pick another model, or ask the user to sign in to Claude on this computer.`);
    }
    const effort = /:(low|medium|high|xhigh|max)$/u.exec(splitPlanSpeed(requested.trim()).reference)?.[1];
    const label = agentMoveModel(runsOn.model, effort) ?? requested;
    await setStellaModel(label);
    options.emit({ conversationId, events: [{ type: "model_picked", pick: label }] });
    return { label };
  };

  const engineHost = (
    engine: DesktopEngineAgents | undefined,
    defaultModel: string,
    chat: () => Chat | undefined,
  ): RemoteAgentHost | undefined => {
    if (!engine) return undefined;
    const settle = async (threadId: string, requestId: string, status?: "canceled") => {
      const opened = chat();
      if (!opened) return;
      const home = (await remoteAgentHome(opened.harness, opened.root.id, threadId, context)) ?? opened.root.id;
      await opened.harness.commit(
        (tx) => noteRemoteReport(tx, home, { threadId, requestId, ...(status ? { status } : {}) }),
        context,
      );
    };
    const descriptionOf = async (threadId: string) => {
      const opened = chat();
      const agents = opened ? (await opened.harness.snapshot(StellaAgentsDoc, opened.root.id, context))?.agents : undefined;
      return agents?.[threadId]?.description ?? threadId;
    };
    return {
      start: async ({ key, description, prompt, model, parentThreadId, workspace }) =>
        await engine.start({
          key,
          description,
          prompt,
          model: model ?? defaultModel,
          ...(parentThreadId ? { parentThreadId } : {}),
          ...(workspace ? { workspace } : {}),
        }),
      message: async ({ key, threadId, message, framed, model }) => {
        const description = await descriptionOf(threadId);
        await engine.message({ key, threadId, description, message, ...(framed ? { framed } : {}), ...(model ? { model } : {}) });
      },
      stop: async (threadId) => {
        const result = await engine.stop(threadId);
        await settle(threadId, `stopped:${threadId}:${Date.now()}`, "canceled");
        return result;
      },
    };
  };

  const deviceHost = (
    conversationId: string,
    deviceId: string,
    chat: () => Chat | undefined,
  ): RemoteAgentHost | undefined => {
    const agents = options.deviceAgents?.(conversationId);
    if (!agents) return undefined;
    const device = async () =>
      (await options.devices?.(conversationId)?.devices().catch(() => undefined))?.find((entry) => entry.deviceId === deviceId);
    const settle = async (threadId: string, requestId: string, status?: "canceled") => {
      const opened = chat();
      if (!opened) return;
      const home = (await remoteAgentHome(opened.harness, opened.root.id, threadId, context)) ?? opened.root.id;
      await opened.harness.commit(
        (tx) => noteRemoteReport(tx, home, { threadId, requestId, ...(status ? { status } : {}) }),
        context,
      );
    };
    const descriptionOf = async (threadId: string) => {
      const opened = chat();
      const known = opened ? (await opened.harness.snapshot(StellaAgentsDoc, opened.root.id, context))?.agents : undefined;
      return known?.[threadId]?.description ?? threadId;
    };
    return {
      start: async ({ key, description, prompt, model, parentThreadId }) => {
        if (model && /^claude-code(?:[/:]|$)/u.test(model)) {
          const there = await device();
          const name = there?.label?.trim() || deviceId;
          if (there?.online && there.availability && !there.availability.capabilities.includes("claude-code")) {
            throw new Error(
              `${name} isn't signed in to Claude Code, so a Claude Code agent can't run there. Ask the user to sign in to Claude on ${name} (in the Account menu there) and try again, or start the agent in the cloud with destination "cloud".`,
            );
          }
        }
        const pick = model ? parseModelPick(splitPlanSpeed(model).reference.replace(/:(?:low|medium|high|xhigh|max)$/u, "")) : undefined;
        if (pick?.kind === "direct" && pick.provider === CHATGPT_PROVIDER_ID) {
          const there = await device();
          const signedIn = there?.online ? deviceEngineSignIns(there.availability?.capabilities) : undefined;
          if (signedIn && !signedIn.includes("chatgpt")) {
            const name = there?.label?.trim() || deviceId;
            throw new Error(
              `${name} isn't signed in to ChatGPT, so "${model}" can't run there and nothing was started. Pick a model that runs there (see the devices list), or ask the user to sign in with ChatGPT in the Account menu on ${name}.`,
            );
          }
        }
        if (pick?.kind === "engine" && pick.engine === ANTIGRAVITY_CLI_PROVIDER_ID) {
          const there = await device();
          const signedIn = there?.online ? deviceEngineSignIns(there.availability?.capabilities) : undefined;
          if (signedIn && !signedIn.includes("antigravity")) {
            const name = there?.label?.trim() || deviceId;
            throw new Error(
              `${name} isn't signed in to Google Antigravity, so "${model}" can't run there and nothing was started. Pick a computer that is (see the devices list), or ask the user to sign in with Google in the Account menu on ${name}.`,
            );
          }
        }
        const started = await agents.start({
          key,
          deviceId,
          description,
          prompt,
          ...(model ? { model } : {}),
          ...(parentThreadId ? { parentThreadId } : {}),
        });
        return { threadId: started.threadId, ...(started.waitingForDevice ? { waiting: true } : {}) };
      },
      message: async ({ key, threadId, message, framed, model }) => {
        if (model) {
          const unfit = deviceModelRefusal(await device(), model);
          if (unfit) throw new Error(`${unfit} Nothing was sent.`);
        }
        const description = await descriptionOf(threadId);
        await agents.message({ key, threadId, description, message, ...(framed ? { framed } : {}), ...(model ? { model } : {}) });
      },
      stop: async (threadId) => {
        const result = await agents.stop(threadId);
        await settle(threadId, `stopped:${threadId}:${Date.now()}`, "canceled");
        return result;
      },
    };
  };

  const noteEngineReport = async (conversationId: string, report: DeliveredReport) => {
    const threadId = report.agentReport?.threadId;
    if (!threadId) return;
    const chat = await ready(conversationId);
    const agent = (await chat.harness.snapshot(StellaAgentsDoc, chat.root.id, context))?.agents[threadId];
    if (!agent?.remote) return;
    await chat.harness.commit(
      (tx) => noteRemoteReport(tx, chat.root.id, { threadId, requestId: report.requestId, text: report.text }),
      context,
    );
  };

  const ensureModel = async (ref: ModelRef | undefined): Promise<void> => {
    const accountProvider = ref ? accountProviderOfRegistryId(ref.provider) : undefined;
    if (ref && accountProvider) await ensureAccountModel(accountProvider, ref.modelId);
    else if (!ref || ref.provider === STELLA_PROVIDER_ID) await ensureProvider(aliasOf(ref));
    else await restoreOwnModel(ref);
  };

  const lacksAntigravityEngine = (agent: Agent): boolean =>
    antigravityCliEngine !== undefined &&
    onAntigravityCli(agent.model) &&
    !agent.extensions.some((extension) => extension.name === ANTIGRAVITY_CLI_ENGINE_EXTENSION);

  const restoreOwnModel = async (ref: ModelRef): Promise<void> => {
    if (onCliEngine(ref)) {
      cliEngineOf(ref.provider)?.ensureModel(ref.modelId);
      return;
    }
    await byok.restore(ref);
  };

  const aliasOf = (model: { modelId: string } | undefined): string =>
    (model && parseStellaModelId(model.modelId)?.alias) || STELLA_DEFAULT_ALIAS;

  const waitForProvider = async (alias?: string): Promise<void> => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await ensureProvider(alias);
      } catch (error) {
        if (!options.siteAuth() && /sign_in_required/.test(String(error))) return;
        if (attempt === 0 && options.siteAuth()) options.report(error);
        await new Promise((resolve) => setTimeout(resolve, backoff(attempt + 1, PROVIDER_RETRY_MS, PROVIDER_RETRY_MAX_MS)));
      }
    }
  };

  const within = <T,>(work: Promise<T>, ms: number, message: string): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new BackendRequestError({ code: "UNAVAILABLE", message, retryable: true, reason: "timeout" })), ms);
      }),
    ]).finally(() => clearTimeout(timer));
  };

  const directoryFor = (conversationId: string): AgentDirectoryHost => {
    const calls = conversationId.startsWith("local_") ? undefined : options.agentThreads;
    const threads = calls && (options.workAccounts?.bind(conversationId, calls) ?? calls);
    /** The cloud answers for the account signed in now, whoever asks. Only a chat known to be that account's gets anything from it. */
    const cloudNow = async () => {
      const account = options.account?.() ?? null;
      if (!threads || !account) return undefined;
      if (await inAccountNow(conversationId)) return threads;
      if ((await ownerIndex())[conversationId]?.owner !== undefined) return undefined;
      const inAccount = await within(askAccount(conversationId), OWNER_ANSWER_MS, "The account did not answer.").catch(() => undefined);
      return inAccount && options.account?.() === account ? threads : undefined;
    };
    const cloudOrRefuse = async () => {
      const cloud = await cloudNow();
      if (!cloud) throw new Error("It isn't known right now that this chat belongs to the account signed in, so it can reach only its own agents. Try again later.");
      return cloud;
    };
    const outsideMoveId = (key: string) =>
      `pi-move:${createHash("sha256").update(`${options.deviceId ?? ""}\0${conversationId}\0${key}`).digest("hex").slice(0, 48)}`;
    const localSessions = async (): Promise<AgentDirectorySessionRow[]> => {
      const rows: AgentDirectorySessionRow[] = [];
      for (const row of options.localSessions?.() ?? []) {
        if (!(await reaches(conversationId, row.conversationId))) continue;
        rows.push({
          ...row,
          active: activeNow.has(row.conversationId),
          where: row.conversationId.startsWith("local_") ? "this computer" : "cloud",
        });
      }
      return rows;
    };
    const localAgentsElsewhere = async (threadIds: readonly string[] | undefined, listContext: Parameters<OpenStellaHarness["agentRecords"]>[0]): Promise<AgentDirectoryAgentRow[]> => {
      if (!threadIds?.length) return [];
      const index = await threadIndex();
      const homes = new Set(threadIds.map((threadId) => index[threadId]).filter((home): home is string => home !== undefined && home !== conversationId));
      const rows: AgentDirectoryAgentRow[] = [];
      for (const home of homes) {
        if (!(await reaches(conversationId, home))) continue;
        const records = await (await ready(home)).agentRecords(listContext).catch(() => []);
        for (const record of records) {
          if (!threadIds.includes(record.threadId) || index[record.threadId] !== home) continue;
          rows.push({
            threadId: record.threadId,
            conversationId: home,
            description: record.description,
            status: record.status === "waiting" ? "waiting" : record.agentStatus,
            where: "this computer",
            updatedAt: record.updatedAt,
            ...(record.waitingFor !== undefined ? { waitingFor: record.waitingFor } : {}),
          });
        }
      }
      return rows;
    };
    return {
      conversationId: async () => conversationId,
      usageLimitPaused: (threadId) => usageLimitPaused(conversationId, threadId),
      claudeSignInHeld: (threadId) => claudeSignInHeld(conversationId, threadId),
      list: async (listContext, listOptions) => {
        const local = await localSessions();
        const cloud = await cloudNow();
        if (!cloud) return { agents: await localAgentsElsewhere(listOptions?.threadIds, listContext), sessions: local };
        try {
          const threadIds = listOptions?.threadIds?.length ? listOptions.threadIds : undefined;
          const remote = await within(
            cloud.directory(conversationId, threadIds),
            DIRECTORY_TIMEOUT_MS,
            "Stella's cloud did not answer.",
          );
          const sessions = new Map(remote.sessions.map((row) => [row.conversationId, row]));
          for (const row of local) {
            const there = sessions.get(row.conversationId);
            sessions.set(
              row.conversationId,
              there
                ? {
                    ...there,
                    title: row.title.trim() ? row.title : there.title,
                    active: row.active || there.active,
                    updatedAt: Math.max(row.updatedAt, there.updatedAt),
                  }
                : row,
            );
          }
          return {
            agents: remote.agents,
            sessions: [...sessions.values()],
          };
        } catch (error) {
          return {
            agents: [],
            sessions: local,
            unavailable: `Stella's cloud did not answer (${error instanceof Error ? error.message : String(error)}), so agents running in the cloud or on other devices are not listed right now.`,
          };
        }
      },
      ...(threads?.history ? { history: async ({ threadId, query }) => await (await cloudOrRefuse()).history!({ threadId, query }) } : {}),
      ...(threads?.sessionHistory
        ? { sessionHistory: async ({ conversationId: session, query }) => await (await cloudOrRefuse()).sessionHistory!(session, query) }
        : {}),
      message: async ({ key, to, text, from, remoteStella, model }) => {
        const id = createHash("sha256").update(`${options.deviceId ?? ""}\0${conversationId}\0${key}`).digest("hex").slice(0, 48);
        const framed = formatAgentMessage(from, text);
        if (!remoteStella && !model && to !== conversationId) {
          if ((await reaches(conversationId, to)) && (chats.has(to) || (await localSessions()).some((row) => row.conversationId === to))) {
            if (await noteOnBrain(to, `agent-note:${id}`, framed)) return { outcome: "queued", threadId: to };
            const chat = await ready(to);
            await followPickedModel(chat);
            const note: TextContent & { stella: { hidden: true } } = { type: "text", text: framed, stella: { hidden: true } };
            await chat.root.submit(
              { type: "input", content: await withClockStamp(chat.root, [note], undefined, true), whenBusy: "followUp", onAbort: "keep", requestId: `agent-note:${id}` },
              context,
            );
            return { outcome: "queued", threadId: to };
          }
          const home = (await threadIndex())[to];
          if (home && home !== conversationId && (await reaches(conversationId, home))) {
            const chat = await ready(home);
            const record = await chat.agentStanding(to, context);
            if (record) {
              await chat.messageAgent({ key: `note:${id}`, threadId: to, message: framed, fromOrchestrator: true }, context);
              return { outcome: record.status === "running" ? "steered" : "resumed", threadId: to };
            }
          }
        }
        const cloud = await cloudNow();
        if (!cloud) return undefined;
        return await within(
          cloud.message({ messageId: `pi-msg:${id}`, to, text, from, ...(model ? { model } : {}) }),
          AGENT_MESSAGE_TIMEOUT_MS,
          "Stella's cloud did not answer, so the message may not have been delivered.",
        );
      },
      stop: async ({ key, threadId, requesterThreadId, elsewhere }) => {
        if (!requesterThreadId && !elsewhere) {
          const home = await chatOfTask(threadId);
          const here = home && (await reaches(conversationId, home)) ? await stopLocalAgent(threadId) : "not_found";
          if (here !== "not_found") return localStopReceipt(threadId, here);
        }
        const cloud = await cloudNow();
        if (!cloud) {
          throw new Error(
            requesterThreadId
              ? `${threadId} is not an agent you started. You can stop only agents you started, at any depth.`
              : `No agent ${threadId} on this computer. This chat is stored only on this computer, so it can stop only agents here.`,
          );
        }
        const id = createHash("sha256").update(`${options.deviceId ?? ""}\0${conversationId}\0${key}`).digest("hex").slice(0, 48);
        return await within(
          cloud.stop({ conversationId, threadId, controlRequestId: `pi-stop:${id}`, ...(requesterThreadId ? { requesterThreadId } : {}) }),
          AGENT_MESSAGE_TIMEOUT_MS,
          "Stella's cloud did not answer, so the stop may not have reached the agent. Read history.threads() for it.",
        );
      },
      ...(threads?.noteModel
        ? {
            noteModel: async (args) => {
              const cloud = await cloudNow();
              return cloud ? (await within(cloud.noteModel!(args), AGENT_MESSAGE_TIMEOUT_MS, "Stella's cloud did not answer.")).noted : false;
            },
          }
        : {}),
      ...(threads?.settleMove
        ? {
            settleMove: async ({ key, threadId }) =>
              await within(
                (await cloudOrRefuse()).settleMove!({ moveId: outsideMoveId(key), threadId }),
                AGENT_MOVE_TIMEOUT_MS,
                "Stella's cloud did not answer, so the move is still unsettled.",
              ),
          }
        : {}),
      ...(threads?.move
        ? {
            move: async ({ key, threadId, to, message, requesterThreadId, model }) => {
              return await within(
                (await cloudOrRefuse()).move!({
                  conversationId,
                  threadId,
                  moveId: outsideMoveId(key),
                  targetDeviceId: to,
                  prompt: message,
                  ...(requesterThreadId ? { requesterThreadId } : {}),
                  ...(model ? { model } : {}),
                }),
                AGENT_MOVE_TIMEOUT_MS,
                "Stella's cloud did not answer, so the move may not have happened. Read history.threads() for it before trying again.",
              );
            },
          }
        : {}),
    };
  };

  const chatOfTask = async (threadId: string): Promise<string | undefined> => {
    const indexed = (await threadIndex())[threadId];
    if (indexed) return indexed;
    const candidates = new Set([...placedIn.values(), ...chats.keys(), ...(await activeSet())]);
    for (const conversationId of candidates) {
      const chat = await open(conversationId).catch(() => undefined);
      const agent = chat ? (await chat.harness.snapshot(StellaAgentsDoc, chat.root.id, context).catch(() => undefined))?.agents[threadId] : undefined;
      if (agent && !agent.remote && agent.conversationId >= 0) return conversationId;
    }
    return undefined;
  };

  const stopLocalAgent = async (
    threadId: string,
    stopKey?: string,
  ): Promise<Pick<AgentSubtreeStop, "root" | "local" | "elsewhere" | "missed"> | "not_found"> => {
    const conversationId = await chatOfTask(threadId);
    if (!conversationId) return "not_found";
    const chat = await ready(conversationId);
    const stopped = await chat.stopAgent(threadId, context, stopKey);
    if (!stopped) return "not_found";
    return { root: stopped.root, local: stopped.local, elsewhere: stopped.elsewhere, missed: stopped.missed };
  };

  const localStopReceipt = (threadId: string, stopped: Pick<AgentSubtreeStop, "root" | "elsewhere" | "missed">): AgentStopResult => {
    const { root } = stopped;
    if ("miss" in root) throw new Error(agentStopMissText([root.miss, ...stopped.missed.filter((miss) => miss !== root.miss)]));
    const own = "receipt" in root ? root.receipt : undefined;
    const below = stopped.elsewhere.filter((result) => result !== own);
    const missed = [...(own?.missed ?? []), ...stopped.missed.filter((miss) => !own?.missed?.includes(miss))];
    return {
      ...(own ?? { threadId, outcome: "stopped" as const, where: "on this computer" }),
      ...(below.length || own?.descendants?.length ? { descendants: [...(own?.descendants ?? []), ...below] } : {}),
      ...(missed.length ? { missed } : {}),
    };
  };

  const appendHiddenNote = async (chat: Chat, conversationId: string, appendId: string, text: string, at: number) => {
    const message = { role: "user" as const, content: [{ type: "text" as const, text }], timestamp: at };
    if (conversationId.startsWith("local_")) {
      await chat.modelsReady;
      await chat.root.submit(
        {
          type: "write",
          requestId: appendId,
          entry: {
            kind: "pi.user",
            model: [{ ...message, content: [{ type: "text", text, stella: { hidden: true } } as TextContent] }],
          },
        },
        context,
      );
      return;
    }
    const journal = options.journal?.(conversationId);
    if (!journal?.appendNote) return;
    for (let attempt = 1; ; attempt += 1) {
      try {
        await journal.appendNote({ appendId, payloadJson: JSON.stringify(messageForSyncedHistory(message)) });
        return;
      } catch (error) {
        if (attempt >= NOTE_APPEND_ATTEMPTS) throw error;
        await new Promise((resolve) => setTimeout(resolve, NOTE_APPEND_RETRY_MS));
      }
    }
  };

  const sendClaudeSignInNote = async (conversationId: string) => {
    const held = loginHeldSince.get(conversationId);
    if (!held?.size) return;
    const since = loginEpisodes.get(conversationId)?.since ?? Math.min(...held.values());
    const chat = await open(conversationId);
    const descriptions = new Map((await chat.agentRecords(context)).map((record) => [record.threadId, record.description]));
    const current = [...(loginHolds.get(conversationId)?.values() ?? [])];
    const email = current.find((hold) => hold.email)?.email;
    const cause = current.length > 0 && current.every((hold) => hold.cause === "keychain") ? ("keychain" as const) : undefined;
    const text = claudeSignInNoteText(
      { name: options.computerName ?? "this computer", ...(options.deviceId ? { deviceId: options.deviceId } : {}) },
      since,
      {
        ...(email ? { email } : {}),
        ...(cause ? { cause } : {}),
        reply: held.has(""),
        tasks: [...held.keys()]
          .filter((threadId) => threadId !== "")
          .map((threadId) => ({ threadId, description: descriptions.get(threadId) ?? threadId })),
      },
    );
    const appendId = `claude-sign-in-${since}-${createHash("sha256").update(`${conversationId}\0${options.deviceId ?? ""}`).digest("hex").slice(0, 12)}`;
    const episode = loginEpisodes.get(conversationId);
    if (episode) episode.noted = true;
    await appendHiddenNote(chat, conversationId, appendId, text, Date.now());
  };

  const sendClaudeSignInBackNote = async (conversationId: string, since: number) => {
    const chat = await open(conversationId);
    const at = Date.now();
    const answeredAt = at - CLAUDE_SIGN_IN_BACK_AFTER_MS;
    const name = options.computerName ?? "this computer";
    const text = [
      "[Claude sign-in back]",
      `Claude Code on ${options.deviceId ? `${name} (device_id: ${options.deviceId})` : name} answers again since ${new Date(answeredAt).toISOString()}: the sign-in problem noted at ${new Date(since).toISOString()} is over, and the work that waited there has continued by itself. Nothing needs doing; if you haven't told the user about it yet, there is no need to now.`,
    ].join("\n");
    const appendId = `claude-sign-in-back-${since}-${createHash("sha256").update(`${conversationId}\0${options.deviceId ?? ""}`).digest("hex").slice(0, 12)}`;
    await appendHiddenNote(chat, conversationId, appendId, text, at);
  };

  /** An engine that keeps a session of its own (Claude Code, Antigravity) would go on with what was erased. */
  const forgetEngineSessions = async (conversationId: string, harness: Harness, conversation: Conversation["id"]) => {
    const sessionId = (await harness.snapshot(ProviderDoc, conversation, context))?.sessionId;
    const role = await harness.snapshot(StellaAgentDoc, conversation, context);
    options.forgetSavedSessions?.(role?.agentType === "general" ? `${conversationId}:${role.threadId}` : conversationId);
    if (sessionId) for (const engine of cliEngines) await engine.forget(sessionId);
  };

  /**
   * The erases whose traces may still be in each chat's stored files, and when to look at them next. What's done is kept
   * in the chat itself (`JournalSyncDoc.scrub`): this process sleeps and starts again often.
   */
  const scrubs = new Map<string, number>();
  const scrubOf = (scrub: JournalScrub | undefined, epoch: number) => (scrub?.epoch === epoch && scrub.pass === SCRUB_PASS ? scrub : undefined);
  let scrubbing = false;
  const quotesHeldIn = (conversationId: string, root: Conversation): QuotesHeld => async (held, erased) => {
    try {
      return await quotesHeld(options.eraseCommand(), { file: path.join(directory, fileName(conversationId)), conversationId: root.id, erased, held });
    } catch (error) {
      console.warn("[pi-chat] nobody could look for quotes of what was erased: replies since are held back", { conversationId, held: held.length });
      options.report(error);
      return undefined;
    }
  };
  const scrubLater = async (conversationId: string, harness: Harness, root: Conversation, epoch: number) => {
    const scrub = scrubOf((await harness.snapshot(JournalSyncDoc, root.id, context))?.scrub, epoch);
    if (!scrub?.done) scrubs.set(conversationId, scrub?.retryAt ?? 0);
  };

  const isWorking = async (chat: Chat): Promise<boolean> => {
    // The last turn counts as ending until someone asks whether the cloud has it.
    await chat.mirror?.delivered(0);
    const inspection = await chat.harness.inspect(context).catch(() => undefined);
    return (
      !inspection ||
      inspection.tasks.length > 0 ||
      inspection.submissions.length > 0 ||
      chat.mirror?.turnOpen() === true ||
      chat.mirror?.hasPendingWork() === true ||
      (chat.mirror?.remoteTurns().length ?? 0) > 0
    );
  };
  const isResting = async (conversationId: string): Promise<boolean> => {
    const chat = await chats.get(conversationId)?.catch(() => undefined);
    if (chat?.paused) return chat.admissionPins === 0;
    return !chat || !(chat.admissionPins > 0 || activeNow.has(conversationId) || (await isWorking(chat)) || chat.admissionPins > 0);
  };

  /** Runs `change` while nothing has a chat's store open, then opens it again for whoever was watching it. */
  const whileClosed = async <T>(conversationId: string, change: () => Promise<T>): Promise<T> => {
    let release!: () => void;
    const changing = new Promise<void>((resolve) => {
      release = resolve;
    });
    const before = retiringChats.get(conversationId);
    const pending = chats.get(conversationId);
    chats.delete(conversationId);
    retiringChats.set(conversationId, changing);
    let watchers = 0;
    let closingStep = "opening";
    const closing = (async () => {
      const chat = await pending?.catch(() => undefined);
      if (chat) {
        watchers = chat.watchers;
        clearInterval(chat.idleCheck);
        clearInterval(chat.followCheck);
        chat.agentLog?.stop();
        closingStep = "streams";
        await Promise.allSettled([chat.mirror?.stop(), chat.safeguardStream.stop(), chat.localLog?.stop(), chat.stream?.stop()]);
        closingStep = "store";
        await chat.harness.close(context).catch(() => undefined);
      }
      closingStep = "an earlier close";
      await before;
    })();
    try {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<true>((resolve) => {
        timer = setTimeout(() => resolve(true), CHAT_CLOSE_WAIT_MS);
      });
      const gaveUp = await Promise.race([closing, late]);
      clearTimeout(timer);
      // Every message waits for this. The store's writer lock keeps a second opener out until the old one has let go.
      if (gaveUp) throw new Error(`A chat's store wasn't changed: closing it took too long (${closingStep}).`);
      const unlock = await takeWriterLock(path.join(directory, fileName(conversationId)));
      try {
        return await change();
      } finally {
        unlock();
      }
    } finally {
      release();
      if (retiringChats.get(conversationId) === changing) retiringChats.delete(conversationId);
      if (watchers > 0) await watchAgain(conversationId, watchers).catch((error: unknown) => options.report(error));
    }
  };
  let closed = false;
  const watchAgain = async (conversationId: string, watchers: number): Promise<void> => {
    let reopened: Chat;
    try {
      reopened = await open(conversationId);
    } catch (error) {
      // The window still shows this chat, so it has to follow it again once it can be opened.
      const retry = setTimeout(() => {
        if (!closed) void watchAgain(conversationId, watchers).catch((failed: unknown) => options.report(failed));
      }, WATCH_AGAIN_MS);
      retry.unref?.();
      throw error;
    }
    reopened.watchers += watchers;
    const stream = await attach(conversationId, reopened);
    options.emit({ conversationId, events: eventsForClients([stream.snapshot], reopened) });
  };

  /** Takes what `job` found out of a chat's store, closing it only for short rounds. False when the chat is in use. */
  const eraseFromChat = async (conversationId: string, job: EraseProcess, helpers: number[]): Promise<boolean> => {
    for (let looks = 0, left = helpers; looks < ERASE_LOOKS; ) {
      if (!(await isResting(conversationId))) return false;
      if (left.length > 0) {
        // First, while a look still finds them: stopped halfway, this is done again.
        const { harness } = await open(conversationId);
        for (const helper of left) await forgetEngineSessions(conversationId, harness, helper as Conversation["id"]);
        left = [];
        if (!(await isResting(conversationId))) return false;
      }
      const started = performance.now();
      const round = await whileClosed(conversationId, () => job.round());
      console.info("[pi-chat] changed a stored chat after an erase", { conversationId, round, closedMs: Math.round(performance.now() - started) });
      await historyIndex.forget(fileName(conversationId));
      if (round === "done") return true;
      if (round === "stale") {
        looks += 1;
        const found = await job.look();
        if (found.rows === 0) return true;
        left = found.helpers;
      } else await new Promise((resolve) => setTimeout(resolve, ERASE_ROUND_MS));
    }
    return false;
  };

  /**
   * The second half of cleaning a chat for an erase: its file and the copies kept of it, once nobody is being answered
   * there. Each file counts by itself, so one that can't be cleaned doesn't have the others done again.
   */
  const scrubWhenIdle = async (conversationId: string): Promise<void> => {
    const due = scrubs.get(conversationId);
    if (due === undefined || scrubbing || Date.now() < due || !(await isResting(conversationId))) return;
    const chat = await chats.get(conversationId)?.catch(() => undefined);
    const doc = chat && (await chat.harness.snapshot(JournalSyncDoc, chat.root.id, context));
    if (!chat || !doc?.cleaned || scrubbing) return;
    scrubbing = true;
    const { cleaned } = doc;
    const { store, copies = [], failures = 0 } = scrubOf(doc.scrub, cleaned.epoch) ?? {};
    const note = async (change: (scrub: JournalScrub) => void) => {
      const { harness, root } = await open(conversationId);
      await harness.commit(async (tx) => {
        const state = await tx.doc(JournalSyncDoc, root.id);
        if (!scrubOf(state.scrub, cleaned.epoch)) state.scrub = { epoch: cleaned.epoch, pass: SCRUB_PASS };
        change(state.scrub!);
        return undefined;
      }, context);
    };
    const file = path.join(directory, fileName(conversationId));
    const scope = { erased: { ...cleaned } };
    const left: string[] = [];
    let storeDone = store;
    try {
      if (storeDone === undefined) {
        const job = startErase(options.eraseCommand(), { file, scope, copy: false });
        try {
          const { rows, helpers, unsigned } = await job.look();
          if (unsigned) console.info("[pi-chat] an erase left messages to helpers that nobody signed", { conversationId, unsigned });
          if (rows > 0 && !(await eraseFromChat(conversationId, job, helpers))) {
            scrubs.set(conversationId, Date.now() + SCRUB_RETRY_MS);
            return;
          }
          storeDone = Date.now();
          await note((scrub) => {
            scrub.store = storeDone;
          });
        } catch (error) {
          options.report(error);
          left.push(path.basename(file));
        } finally {
          job.stop();
        }
      }
      for (const copy of await storeCopies(file)) {
        const name = path.basename(copy.file);
        // One made after the store was cleaned is clean.
        if (copies.includes(name) || copy.at > (storeDone ?? Infinity)) continue;
        const job = startErase(options.eraseCommand(), { file: copy.file, scope, copy: true });
        try {
          await job.look();
          await job.round();
          await note((scrub) => {
            scrub.copies = [...(scrub.copies ?? []), name];
          });
        } catch (error) {
          options.report(error);
          left.push(name);
        } finally {
          job.stop();
        }
      }
      const retryAt = Date.now() + Math.min(SCRUB_RETRY_MAX_MS, SCRUB_RETRY_MS * 2 ** failures);
      await note((scrub) => {
        if (left.length === 0) {
          scrub.done = true;
          delete scrub.retryAt;
        } else {
          scrub.failures = failures + 1;
          scrub.retryAt = retryAt;
        }
      });
      if (left.length === 0) scrubs.delete(conversationId);
      else scrubs.set(conversationId, retryAt);
      console.info("[pi-chat] cleaned the stored chat after an erase", {
        conversationId,
        ...(left.length > 0 ? { left, retryAt: new Date(retryAt).toISOString() } : {}),
      });
      options.cleanedAfterErase?.();
    } catch (error) {
      scrubs.set(conversationId, Date.now() + SCRUB_RETRY_MS);
      options.report(error);
    } finally {
      scrubbing = false;
    }
  };
  const goingOn = new Map<string, Promise<void>>();
  const open = async (conversationId: string): Promise<Chat> => {
    const chat = await openAsItIs(conversationId);
    if (!chat.paused || (await waitsForItsAccount(conversationId))) return chat;
    // Its account is back: opened anew, with its journal and log, for whoever is watching it too.
    const current = await chats.get(conversationId)?.catch(() => undefined);
    if (current !== chat && !goingOn.has(conversationId)) return await openAsItIs(conversationId);
    const again = goingOn.get(conversationId) ?? whileClosed(conversationId, async () => undefined).finally(() => goingOn.delete(conversationId));
    goingOn.set(conversationId, again);
    await again;
    return await openAsItIs(conversationId);
  };
  const openAsItIs = (conversationId: string): Promise<Chat> => {
    let chat = chats.get(conversationId);
    if (!chat && options.onOtherServer?.(conversationId)) {
      // Whatever it does next (a waiting send, an unfinished task) would take its messages to this server.
      return Promise.reject(new Error("This chat stays with the server it was written on."));
    }
    if (!chat) {
      let opened: Chat | undefined;
      const notesTried = new Map<string, number>();
      let generation: Promise<Chat> | undefined;
      let storageRef: Awaited<ReturnType<typeof openBunSqliteStorage>> | undefined;
      let harnessRef: Harness | undefined;
      const undo: Array<() => unknown> = [];
      let retired = false;
      let letGo!: () => void;
      const released = new Promise<void>((resolve) => {
        letGo = resolve;
      });
      const retire = () => {
        if (retired) return;
        retired = true;
        if (generation && chats.get(conversationId) === generation) chats.delete(conversationId);
        retiringChats.set(conversationId, released);
        void released.then(() => {
          if (retiringChats.get(conversationId) === released) retiringChats.delete(conversationId);
        });
      };
      const previous = retiringChats.get(conversationId);
      chat = (async () => {
        await previous;
        await reopenForgotten(conversationId);
        let paused = await waitsForItsAccount(conversationId);
        await mkdir(directory, { recursive: true });
        const file = path.join(directory, fileName(conversationId));
        const storage = await openBunSqliteStorage(file);
        storageRef = storage;
        const devices = options.devices?.(conversationId);
        const brain = options.brain?.(conversationId);
        const agentLogs = options.agentLogs && (options.workAccounts?.bind(conversationId, options.agentLogs) ?? options.agentLogs);
        const agentLogTransport: AgentLogTransport | undefined =
          !paused && !conversationId.startsWith("local_") && agentLogs && options.deviceId
            ? (() => {
                const holder = agentLogDeviceHolder(options.deviceId);
                let cwdRefused = false;
                return {
                  holder,
                  conversationId,
                  append: async ({ threadId, records, cwd }) => {
                    if (!cwd || cwdRefused) return await agentLogs.append({ threadId, conversationId, holder, records });
                    try {
                      return await agentLogs.append({ threadId, conversationId, holder, records, cwd });
                    } catch (error) {
                      if ((error as { code?: unknown } | null)?.code !== "BAD_REQUEST") throw error;
                      const sent = await agentLogs.append({ threadId, conversationId, holder, records });
                      cwdRefused = true;
                      return sent;
                    }
                  },
                  read: (args) => agentLogs.read(args),
                  // The chat's own journal reads the owner's stored images; a cloud agent's images live there too.
                  image: async (ref) => (await options.journal?.(conversationId)?.image?.(ref)) ?? "unsupported",
                };
              })()
            : undefined;
        const agentLog = agentLogTransport
          ? agentLogSync({
              harness: () => harnessRef,
              transport: () => agentLogTransport,
              report: options.report,
              onAppend: (stat) => console.info(`[agent-log] append ${JSON.stringify(stat)}`),
              context,
            })
          : undefined;
        if (agentLog) undo.push(() => agentLog.stop());
        const handoff = options.agentHandoff;
        const handoffIdOf = (move: Pick<AgentMove, "threadId" | "key">) =>
          `move:${createHash("sha256").update(`${conversationId}\0${move.threadId}\0${move.key}`).digest("hex").slice(0, 40)}`;
        const moveAgent =
          agentLog && handoff
            ? async (move: AgentMove): Promise<{ where: string } | { error: string }> => {
                try {
                  await agentLog.flush(move.agentConversationId);
                } catch (error) {
                  return {
                    error: `your conversation couldn't be saved to Stella's cloud (${error instanceof Error ? error.message : String(error)}).`,
                  };
                }
                await options.flushClaudeSessions?.().catch((error: unknown) => options.report(error));
                const listed = await devices?.devices().catch(() => undefined);
                const from = listed?.find((entry) => entry.deviceId === options.deviceId)?.label?.trim() || "the computer you ran on";
                const brief = move.brief.length > 6_000 ? `${move.brief.slice(0, 6_000)}\n[brief cut]` : move.brief;
                const model = move.pick ?? agentMoveModel(move.model, move.thinkingLevel);
                const ends = moveEnds({ name: from, ...(options.deviceId ? { deviceId: options.deviceId } : {}) }, { name: move.name, deviceId: move.deviceId });
                const moved = await handoff({
                  handoffId: handoffIdOf(move),
                  threadId: move.threadId,
                  conversationId,
                  targetDeviceId: move.deviceId,
                  prompt: movedAgentBrief(ends.from, ends.where, brief, [], move.pick),
                  ...(model ? { model } : {}),
                  ...(move.cwd ? { cwd: move.cwd } : {}),
                  ...(move.scheduled ? { scheduled: true as const } : {}),
                  ...(move.starterDebt ? { starterDebt: move.starterDebt } : {}),
                  ...(move.starterAnswered?.length ? { starterAnswered: move.starterAnswered } : {}),
                });
                return { where: moved.where };
              }
            : undefined;
        const settleHandoff = options.agentSettleMove;
        const settleMove =
          moveAgent && settleHandoff
            ? async (move: Pick<AgentMove, "threadId" | "key">) => await settleHandoff(conversationId, { moveId: handoffIdOf(move), threadId: move.threadId })
            : undefined;
        const turnEnded = async () => {
          const deadline = performance.now() + BRAIN_HANDOFF_WAIT_MS;
          while (performance.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 1_000));
            if (opened && (await opened.harness.snapshot(LiveDoc, opened.root.id, context))?.run === undefined) return;
          }
        };
        const switchBrainModel = async (requested: string, brief: string | undefined, callKey: string) => {
          const { label } = await pickStellaModel(conversationId, requested);
          if (brief !== undefined) {
            const requestId = `switch-model:${createHash("sha256").update(`${conversationId}\0${callKey}\0${label}\0${brief}`).digest("hex").slice(0, 32)}`;
            void turnEnded()
              .then(() => automation(conversationId, { requestId, prompt: switchedBrainBrief(label, brief), visible: false }))
              .then((result) => {
                if (result.status !== "ok") options.report(new Error(`Continuing on ${label} failed: ${result.error}`));
              })
              .catch((error: unknown) => options.report(error));
          }
          return { label };
        };
        const execution = desktopExecution({
          ...(moveAgent ? { moveAgent, leftBehind: workLeftBehind, ...(settleMove ? { settleMove } : {}) } : {}),
          switchBrainModel: (requested, brief, _context, callKey) => switchBrainModel(requested, brief, callKey),
          ...(options.deviceId ? { deviceId: options.deviceId } : {}),
          localOnly: conversationId.startsWith("local_"),
          ...(devices ? { devices } : {}),
          ...(brain ? { brain } : {}),
          turnEnded,
          brainMoved: (record) => rememberBrain(conversationId, { record, host: otherHost(record) }),
          report: options.report,
        });
        const destination: ExecutionDestination = {
          kind: "device",
          deviceId: options.deviceId ?? "this-computer",
          label: "This computer",
        };
        let settleStanding!: (held: boolean) => void;
        const standing = new Promise<boolean>((resolve) => {
          settleStanding = resolve;
        });
        let resumedRun: TaskId | undefined;
        const {
          harness,
          refreshTools,
          turnLimits,
          startAgent,
          agentRecords,
          threadHistory,
          messageAgent,
          stopAgent,
          agentStanding,
          recheckWaiting,
          runPlacedAgent,
          keptModel,
          steerPlacedAgent,
          settleFinishedWaits,
        } =
          await openStellaHarness(
          {
            storage,
            models: modelsForWorkOf(conversationId, models),
            ...(options.simulateSafeguardBlocks ? { simulateSafeguardBlocks: true } : {}),
            ...(options.handoffAtTokens !== undefined ? { handoffAtTokens: options.handoffAtTokens } : {}),
            sources: desktopContextSources({
              stellaHome: options.dataDir,
              backendUrl: options.siteAuth()?.baseUrl,
              signedIn: () => options.siteAuth() !== null,
              ...(options.accountStanding
                ? {
                    standing: async () => {
                      const standing = await options.accountStanding!();
                      return othersWork(conversationId) ? undefined : standing;
                    },
                  }
                : {}),
              ...(options.memoryEnabled ? { memoryEnabled: options.memoryEnabled } : {}),
              destination,
              ...(options.executionContext
                ? {
                    executionContext: async () => {
                      const read = await sharedExecutionContext();
                      return othersWork(conversationId) ? undefined : read;
                    },
                  }
                : {}),
              placement: async () => await placementArrival(conversationId),
              locale: async () =>
                opened && (await opened.harness.snapshot(LocaleDoc, opened.root.id, context))?.locale,
              cloudStored: !conversationId.startsWith("local_"),
            }),
            agents: (() => {
              const { agentStarted, agentRunEnded, agentRecord } = options;
              const attempts = async (threadId: string) => {
                if (!opened) return 1;
                const state = await opened.harness.snapshot(StellaAgentsDoc, opened.root.id, context);
                return Math.max(
                  1,
                  Object.values(state?.calls ?? {}).filter((call) => call.threadId === threadId && call.reporter >= 0).length,
                );
              };
              const cloud = engineHost(options.cloudThreads?.(conversationId), "default", () => opened);
              return desktopAgentsHost({
                ...(options.deviceId ? { deviceId: options.deviceId } : {}),
                ...(cloud ? { cloud } : {}),
                ...(options.deviceAgents?.(conversationId)
                  ? { devices: (deviceId: string) => deviceHost(conversationId, deviceId, () => opened) }
                  : {}),
                agentModel: (requested, _caller, placement) => agentModel(conversationId, requested, placement),
                engine: (id) => (id === CLOUD_THREAD_ENGINE ? cloud : undefined),
                directory: directoryFor(conversationId),
                dataDir: options.dataDir,
                ...(options.endAgentShells ? { endAgentShells: options.endAgentShells } : {}),
                ...(options.endAgentCodeRuntime ? { endAgentCodeRuntime: options.endAgentCodeRuntime } : {}),
                stopAgentTurn: (threadId) => {
                  for (const engine of cliEngines) engine.stop(conversationId, threadId);
                },
                endTask: (threadId) => endTaskHere(conversationId, threadId, "stopped"),
                ...(options.endedCommands ? { endedCommands: options.endedCommands } : {}),
                ...(options.wakeSources ? { wakeSources: options.wakeSources } : {}),
                ...(options.startedWakeSince ? { startedWakeSince: options.startedWakeSince } : {}),
                execution: execution.host,
                ...(agentLog && agentLogTransport
                  ? {
                      agentLog: {
                        kick: agentLog.kick,
                        importInto: async (agentConversationId, threadId, runContext) => {
                          const into = harnessRef;
                          const conversation = into ? await into.conversation(agentConversationId, runContext) : undefined;
                          if (!into || !conversation) throw new Error("this chat isn't open here.");
                          return await importAgentLog(into, conversation, agentLogTransport, threadId, runContext);
                        },
                      },
                    }
                  : {}),
                ensureModel: (model) => ensureModel(model),
                fitModel: async (agentConversationId, model, adopt, runContext) => {
                  const into = harnessRef;
                  const conversation = into ? await into.conversation(agentConversationId, runContext) : undefined;
                  if (!into || !conversation) return;
                  const window = handoverWindowOf(model, "worker");
                  const fit = await fitForHandover({ harness: into, conversation, window, context: runContext, adopt, report: options.report });
                  if (fit.fit !== "fits") console.info("[stella-handover] task", { agentConversationId, to: model, ...fit });
                },
                beginAgentRun: async (run) => {
                  runStarted(run.threadId, run.runId);
                  await teardownSettled(run.threadId);
                  if (!opened) return;
                  if (run.parentThreadId) subagentThreads.add(run.threadId);
                  if (run.parentConversationId !== opened.root.id) {
                    if (!run.parentThreadId) return;
                    await noteAgentThread(run.threadId, conversationId);
                    agentStarted?.({
                      conversationId,
                      threadId: run.threadId,
                      description: run.description,
                      attempt: run.attempt,
                      parentThreadId: run.parentThreadId,
                    });
                    return;
                  }
                  await noteAgentThread(run.threadId, conversationId);
                  const state = await opened.harness.snapshot(StellaAgentsDoc, opened.root.id, context);
                  const agent = state?.agents[run.threadId];
                  if (agent?.origin !== undefined) return;
                  agentStarted?.({
                    conversationId,
                    threadId: run.threadId,
                    description: agent?.description ?? run.threadId,
                    attempt: run.attempt,
                    ...(agent?.scheduled ? { scheduled: true as const } : {}),
                  });
                },
                ...(agentRunEnded || agentRecord
                  ? {
                      endAgentRun: async (run, _context, end) => {
                        runEnded(run.threadId, run.runId);
                        const outcome = agentRunOutcome(end);
                        if (!end?.waiting && (end?.finished || end?.error !== undefined)) {
                          void endTaskHere(conversationId, run.threadId, "ended");
                        }
                        agentRunEnded?.({
                          conversationId,
                          threadId: run.threadId,
                          interrupted: outcome === undefined,
                          waiting: end?.waiting === true,
                          finished: end?.finished === true,
                          ...(end?.answer ? { report: end.answer } : {}),
                        });
                        if (end?.waitingFor !== undefined && agentRecord && opened) {
                          const state =
                            run.parentConversationId === opened.root.id
                              ? await opened.harness.snapshot(StellaAgentsDoc, opened.root.id, context)
                              : undefined;
                          if (state?.agents[run.threadId]?.origin === undefined) {
                            agentRecord({
                              kind: "waiting",
                              conversationId,
                              threadId: run.threadId,
                              attempt: run.attempt,
                              text: end.answer ?? "",
                              waitingFor: end.waitingFor,
                              ...(end.wakers ? { wakers: end.wakers } : {}),
                            });
                          }
                        }
                        if (end?.finished && !end.answer) {
                          const state =
                            run.parentConversationId === opened?.root.id
                              ? await opened.harness.snapshot(StellaAgentsDoc, opened.root.id, context)
                              : undefined;
                          if (state?.agents[run.threadId]?.origin === undefined) {
                            agentRecord?.({ kind: "finished", conversationId, threadId: run.threadId, attempt: run.attempt });
                          }
                          return;
                        }
                        if (!run.parentThreadId || !outcome || end?.waiting || !agentRecord) return;
                        agentRecord({ kind: "ended", conversationId, threadId: run.threadId, attempt: run.attempt, ...outcome });
                      },
                    }
                  : {}),
                reportsFromLedger: () => !conversationId.startsWith("local_"),
                deliverReport: async (report, context) => {
                  if (report.settled || report.ledger) return;
                  if (await noteOnBrain(conversationId, report.requestId, report.text, report.threadId)) return;
                  const root = await harness.conversation(report.rootConversationId, context);
                  if (!root) return;
                  if (opened && root.id === opened.root.id) await followPickedModel(opened);
                  await root.submit(
                    {
                      type: "input",
                      content: await withClockStamp(root, report.text, undefined, true),
                      whenBusy: "followUp",
                      onAbort: "keep",
                      requestId: report.requestId,
                    },
                    context,
                  );
                },
                deliverNote: async (note, context) => {
                  if (!conversationId.startsWith("local_") && options.agentThreads) {
                    await options.agentThreads.note({
                      noteId: `note:${createHash("sha256").update(`${options.deviceId ?? ""}\0${conversationId}\0${note.requestId}`).digest("hex").slice(0, 48)}`,
                      conversationId,
                      fromThreadId: note.threadId,
                      text: note.text,
                    });
                    return;
                  }
                  const root = await harness.conversation(note.rootConversationId, context);
                  if (!root) throw new Error("Stella is not reachable from here.");
                  if (opened && root.id === opened.root.id) await followPickedModel(opened);
                  const hidden: TextContent & { stella: { hidden: true } } = { type: "text", text: note.text, stella: { hidden: true } };
                  await root.submit(
                    { type: "input", content: await withClockStamp(root, [hidden], undefined, true), whenBusy: "followUp", onAbort: "keep", requestId: note.requestId },
                    context,
                  );
                },
                ...(agentRecord
                  ? {
                      agentReported: ({ threadId, status, report, attempt }) => {
                        agentRecord({ kind: "reported", conversationId, threadId, attempt, status, report });
                      },
                      agentStopped: async ({ threadId }) => {
                        if (opened && (await opened.harness.snapshot(StellaAgentsDoc, opened.root.id, context))?.agents[threadId]?.origin !== undefined) {
                          return;
                        }
                        agentRecord({ kind: "stopped", conversationId, threadId, attempt: await attempts(threadId) });
                      },
                    }
                  : {}),
              });
            })(),
            ...(options.tools ? { tools: options.tools(conversationId), hostShell: true } : {}),
            extensions: [
              journalTurnGate(standing, () => resumedRun),
              ...(options.placementSettled
                ? [
                    placedTaskGate(options.placementSettled, async (api, gateContext) => {
                      const role = await api.snapshot(StellaAgentDoc, api.conversationId, gateContext);
                      if (!role?.threadId || role.parentConversationId === undefined) return false;
                      const parent = await api.snapshot(StellaAgentsDoc, role.parentConversationId as ConversationId, gateContext);
                      return (
                        parent?.agents[role.threadId]?.placedAs !== undefined ||
                        Object.entries(parent?.calls ?? {}).some(
                          ([key, call]) => call.threadId === role.threadId && key.startsWith(PLACED_CALL_PREFIX),
                        )
                      );
                    }),
                  ]
                : []),
              ...(agentLog ? [agentLog.extension()] : []),
              ...cliEngines.map((engine) => engine.extension(conversationId)),
            ],
            env: environments.env,
            erasedSummary: {
              claim: async (through) => {
                const used = notesTried.get(through) ?? 0;
                notesTried.set(through, used + 1);
                return used < NOTES_REBUILD_ATTEMPTS;
              },
              earlier: async ({ entry }, maxChars) => {
                if (!opened) return [];
                const { harness, root } = opened;
                const { cleaned, scrub } = (await harness.snapshot(JournalSyncDoc, root.id, context)) ?? {};
                // Once the store itself is clean there is nothing left to look for.
                const clean = cleaned !== undefined && scrubOf(scrub, cleaned.epoch)?.store !== undefined;
                return await messagesBefore(harness, root, entry, maxChars, EARLIER_TOOL_RESULT_CHARS, cleaned ?? { at: 0 }, clean ? async () => [] : quotesHeldIn(conversationId, root), context);
              },
              rebuilt: async () => console.info("[pi-chat] notes written again", { conversationId }),
            },
            turnLimits: { engines: cliEngines },
            onReport: (report: unknown) => {
              if ((report as { kind?: unknown } | null)?.kind === "storage_failed") retire();
              options.report(report);
            },
          },
          context,
        );
        harnessRef = harness;
        readings.observe(harness);
        const initialPick = parseModelPick(options.stellaModel?.());
        const initialEngine = initialPick?.kind === "engine" ? cliEngineOf(initialPick.engine) : undefined;
        const initialModel = initialEngine ? initialEngine.ensureModel(initialPick!.kind === "engine" ? initialPick!.modelId : "default") : stellaModelRef("orchestrator");
        const orchestrator = orchestratorAgent(initialModel);
        const root = await harness.root(context, { agent: orchestrator });
        turnLimits.bind(harness, root);
        let rootAgent = await root.agent(context);
        if (offersAgentTools(rootAgent)) {
          await root.configure(orchestrator, context);
          rootAgent = await root.agent(context);
        }
        resumedRun = (await harness.snapshot(LiveDoc, root.id, context))?.run?.taskId;
        const resumed = resumedRun !== undefined;
        const log = options.localLog?.(conversationId);
        const localLog = log
          ? await localLogMirror({
              harness,
              root,
              log,
              report: options.report,
              context,
              deferWhileRunning: Boolean(options.journal),
            })
          : undefined;
        if (localLog) undo.push(() => localLog.stop());
        const rootModel = rootAgent.model;
        if (rootModel && lacksAntigravityEngine(rootAgent)) {
          await root.configure({ extensions: orchestratorAgent(rootModel).extensions }, context);
        }
        const aliases = new Set<string>();
        const accountRefs: ModelRef[] = [];
        const seenAccount = new Set<string>();
        const seenOwn = new Set<string>();
        const localAgents = Object.values((await harness.snapshot(StellaAgentsDoc, root.id, context))?.agents ?? {}).filter(
          (agent) => !agent.remote && agent.conversationId >= 0,
        );
        const ownModelsToRestore: ModelRef[] = [];
        await Promise.all(
          localAgents.map(async (agent) => {
            const agentConvId = agent.conversationId as ConversationId;
            const agentDoc = await harness.snapshot(AgentDoc, agentConvId, context);
            const model = agentDoc?.model;
            if (!model) return;
            if (antigravityCliEngine !== undefined && onAntigravityCli(model)) {
              const conversation = await harness.conversation(agentConvId, context);
              const settings = await conversation?.agent(context);
              if (conversation && settings && lacksAntigravityEngine(settings)) {
                await conversation.configure({ extensions: { ...agentToolSelection, ...engineExtensionChange(model) } }, context);
              }
            }
            const modelKey = `${model.provider}\0${model.modelId}`;
            if (accountProviderOfRegistryId(model.provider)) {
              if (!seenAccount.has(modelKey)) {
                seenAccount.add(modelKey);
                accountRefs.push(model);
              }
            } else if (model.provider !== STELLA_PROVIDER_ID) {
              if (!seenOwn.has(modelKey)) {
                seenOwn.add(modelKey);
                ownModelsToRestore.push(model);
              }
            } else if ((await harness.snapshot(LiveDoc, agentConvId, context))?.run) {
              aliases.add(aliasOf(model));
            }
          }),
        );
        for (const model of ownModelsToRestore) await restoreOwnModel(model);
        if (rootModel && accountProviderOfRegistryId(rootModel.provider)) {
          const modelKey = `${rootModel.provider}\0${rootModel.modelId}`;
          if (!seenAccount.has(modelKey)) accountRefs.push(rootModel);
        } else if (rootModel && rootModel.provider !== STELLA_PROVIDER_ID) {
          const modelKey = `${rootModel.provider}\0${rootModel.modelId}`;
          if (!seenOwn.has(modelKey)) await restoreOwnModel(rootModel);
        } else {
          aliases.add(aliasOf(rootModel));
        }
        const modelsReady: Promise<void> =
          aliases.size === 0 && accountRefs.length === 0
            ? Promise.resolve()
            : Promise.all([
                ...[...aliases].map((alias) => waitForProvider(alias)),
                ...accountRefs.map((ref) => ensureModel(ref).catch((error: unknown) => options.report(error))),
              ]).then(() => undefined);
        if (paused && conversationId.startsWith("local_")) {
          // It was done just before the sign-out, so the chat is anyone's again.
          const { tasks, submissions } = await harness.inspect(context);
          paused = tasks.length > 0 || submissions.length > 0;
          if (!paused) {
            leftForAccount.delete(conversationId);
            await markActive(conversationId, false);
            await noteLocalWork(conversationId, "");
          }
        }
        if (paused) {
          leftForAccount.add(conversationId);
          startNothing(harness, root);
        } else void modelsReady.then(() => harness.resume());
        if (!paused && options.agentRecord && !conversationId.startsWith("local_")) {
          const { agentRecord } = options;
          void settleFinishedWaits(context)
            .then((settled) => {
              for (const agent of settled) agentRecord({ kind: "finished", conversationId, threadId: agent.threadId, attempt: agent.attempt });
            })
            .catch((error: unknown) => options.report(error));
        }
        const journal = paused || (await otherAccountsChat(conversationId)) ? undefined : options.journal?.(conversationId);
        let historyFill: Promise<void> | undefined;
        if (journal?.appendHistory && journal.takeFresh?.()) {
          // A fresh journal is filled from the whole history once. Legacy rows still waiting on the background import
          // would never reach it later (the mirror skips imported rows), so the fill waits for that import; it then runs
          // off the open, and `caughtUp()` waits for it before a submit can mirror a newer turn ahead of it.
          const fill = async () => {
            if (localLog?.hasPendingImport?.()) await localLog.importNow().catch((error: unknown) => options.report(error));
            await historyRecords({ harness, root })
              .then((records) => appendHistory(journal, `history:${conversationId}`, records))
              .catch((error: unknown) => options.report(error));
          };
          if (localLog?.hasPendingImport?.()) historyFill = fill();
          else await fill();
        }
        const ungatedMirror = journal
          ? await journalMirror({
              harness,
              root,
              journal,
              report: options.report,
              onRemoteTurns: (turns) => {
                if (opened?.watchers) options.emit({ conversationId, events: [{ type: "remote_turns", turns }] });
                if (turns.length > 0) {
                  brains.delete(conversationId);
                  void brainHost(conversationId).catch((error: unknown) => options.report(error));
                }
              },
              onUsageLimit: (card, at) => noteCloudUsageLimit(conversationId, card, at),
              account: () => options.account?.() ?? null,
              onAccount: (inAccount, account) => noteAccountAnswer(conversationId, inAccount, account),
              onViewRestore: async (card) => {
                await applyViewRestore(options.dataDir, { filePath: card.filePath, source: card.source, createdAt: card.createdAt, restoredFrom: card.restoredFrom ?? card.createdAt, told: "orchestrator" });
              },
              safeguardInfo: safeguardInfoOf,
              onSafeguard: (event) => noteSafeguard(conversationId, { harness, root }, [event]),
              onSafeguardCard: (card, record) => applySafeguardCard(conversationId, { harness, root }, card, record),
              onErased: async (erased, cleaning) => {
                options.erased?.(conversationId, erased, cleaning);
                if (cleaning) await forgetEngineSessions(conversationId, harness, root.id);
                await scrubLater(conversationId, harness, root, erased.epoch);
              },
              quotesHeld: quotesHeldIn(conversationId, root),
              window: async () => {
                const { model } = await root.agent(context);
                return model ? handoverWindowOf(model, "orchestrator") : 0;
              },
              ...(brain ? { readBrain: () => brain.read() } : {}),
              onRelayFailed: (requestId, message) => {
                if (!userSend(requestId)) return;
                options.emit({ conversationId, events: [{ type: "send_failed", requestId, message }] });
              },
              resumed,
              context,
            })
          : undefined;
        if (ungatedMirror) undo.push(() => ungatedMirror.stop());
        const mirror: JournalMirror | undefined = ungatedMirror
          ? { ...ungatedMirror, importNow: (importOptions) => modelsReady.then(() => ungatedMirror.importNow(importOptions)) }
          : undefined;
        void (mirror ? mirror.standing : Promise.resolve(true)).then(settleStanding);
        const shared = mirror && !journal?.soleWriter ? mirror : undefined;
        void shared?.importNow().catch((error: unknown) => options.report(error));
        let pulling = false;
        let pullAgain = false;
        const journalAdvanced = shared
          ? () => {
              if (pulling) {
                pullAgain = true;
                return;
              }
              pulling = true;
              void (async () => {
                do {
                  pullAgain = false;
                  await shared.importNow({ force: true });
                } while (pullAgain);
              })()
                .catch((error: unknown) => options.report(error))
                .finally(() => {
                  pulling = false;
                });
            }
          : undefined;
        const idleCheck = setInterval(() => {
          if (paused) return;
          void (async () => {
            const inspection = await harness.inspect(context);
            let awaitingCloud = false;
            if (shared) {
              const agentsDoc = await harness.snapshot(StellaAgentsDoc, root.id, context);
              const hasRemote = Object.values(agentsDoc?.agents ?? {}).some((agent) => agent.remote);
              if (hasRemote) {
                awaitingCloud = (await agentRecords(context)).some(
                  (agent) => agent.placement.kind === "cloud" && agent.status === "running",
                );
              }
            }
            const busy = inspection.tasks.length > 0 || inspection.submissions.length > 0 || awaitingCloud;
            // What was only just let through may not have reached the chat's store yet.
            const beginsNow = (opened?.admissionPins ?? 0) > 0 || steadyNow() - (begunAt.get(conversationId) ?? -Infinity) < BEGINS_MS;
            if (busy || !beginsNow) await markActive(conversationId, busy);
            await scrubWhenIdle(conversationId);
            if (opened) await settleWaitingWork(conversationId, opened);
            const watched = Boolean(opened?.watchers);
            if ((!watched && awaitingCloud) || (watched && (shared?.remoteTurns().length ?? 0) > 0)) {
              await shared?.importNow();
            }
          })().catch((error: unknown) => options.report(error));
        }, IDLE_CHECK_MS);
        idleCheck.unref?.();
        undo.push(() => clearInterval(idleCheck));
        let following = false;
        let followFailures = 0;
        let followAfter = 0;
        let brainReadAt = 0;
        const followCheck = setInterval(() => {
          if (opened?.watchers && shared && steadyNow() - brainReadAt >= BRAIN_WATCH_MS) {
            brainReadAt = steadyNow();
            void recheckBrainHost(conversationId).catch((error: unknown) => options.report(error));
          }
          if (!shared || following || !opened) return;
          if (opened.watchers > 0 || !shared.turnOpen()) return;
          if (steadyNow() < followAfter) return;
          following = true;
          void shared
            .importNow()
            .then(() => {
              followFailures = 0;
              followAfter = 0;
            })
            .catch((error: unknown) => {
              if (followFailures === 0) options.report(error);
              followFailures += 1;
              followAfter = steadyNow() + backoff(followFailures + 1, FOLLOW_MS, FOLLOW_BACKOFF_MAX_MS);
            })
            .finally(() => {
              following = false;
            });
        }, FOLLOW_MS);
        followCheck.unref?.();
        undo.push(() => clearInterval(followCheck));
        const promptIds = new Set<string>();
        const initiallyEmpty = (await root.entries({}, 1, undefined, context)).items.length === 0;
        let safeguardChain: Promise<void> = Promise.resolve();
        const rootCommitObserver = harness.observeCommits({
          advance: (publication) => {
            const noted: SafeguardEvent[] = [];
            for (const change of publication.changes) {
              if (change.type !== "entry" || change.value.conversationId !== root.id) continue;
              const entry = change.value;
              if (
                opened &&
                (entry.kind === SAFEGUARD_ENTRY_KIND ||
                  (entry.data as { safeguardCleared?: unknown } | undefined)?.safeguardCleared === true ||
                  entry.edits?.some((edit) => edit.action === "omit"))
              ) {
                opened.voiceHistoryCache = undefined;
              }
              if (entry.kind === "pi.user") {
                const content = (entry.model?.[0] as { content?: unknown } | undefined)?.content;
                if (Array.isArray(content)) {
                  for (const part of content) {
                    const id = (part as { stella?: { clientMsgId?: unknown } } | null)?.stella?.clientMsgId;
                    if (typeof id === "string" && id) promptIds.add(id);
                  }
                }
              } else if (entry.kind === "pi.assistant") {
                const message = entry.model?.[0] as AssistantMessage | undefined;
                if (!message) continue;
                if (isSafeguardBlock(message)) {
                  noted.push({ e: "blocked", turnId: `entry:${entry.id}`, info: safeguardInfoOf(message) });
                } else if (message.stopReason === "stop") {
                  noted.push({ e: "replied" });
                }
              }
            }
            if (noted.length > 0) {
              safeguardChain = safeguardChain
                .then(() => noteSafeguard(conversationId, { harness, root }, noted))
                .catch(options.report);
            }
          },
          end: () => undefined,
        });
        const safeguardStream = {
          stop: async () => {
            rootCommitObserver.detach();
            await safeguardChain;
          },
        };
        undo.push(() => safeguardStream.stop());
        // A storage error fails the pi session for good (pi-durable 1.2): drop this chat so the next use opens it
        void harness.closed.then(async (end) => {
          if (end.kind === "failed") retire();
          letGo();
          if (end.kind !== "failed") return;
          options.report(new Error(`The pi session of ${conversationId} failed; it opens again.`, { cause: end.error }));
          clearInterval(idleCheck);
          clearInterval(followCheck);
          agentLog?.stop();
          const watchers = opened?.watchers ?? 0;
          await Promise.allSettled([mirror?.stop(), safeguardStream.stop(), localLog?.stop(), opened?.stream?.stop()]);
          if (watchers === 0) return;
          const reopened = await open(conversationId);
          reopened.watchers += watchers;
          const stream = await attach(conversationId, reopened);
          options.emit({ conversationId, events: eventsForClients([stream.snapshot], reopened) });
        }).catch((error: unknown) => options.report(error));
        opened = {
          paused,
          harness,
          root,
          modelsReady,
          safeguardStream,
          refreshTools,
          startAgent,
          agentRecords,
          threadHistory,
          messageAgent,
          stopAgent,
          agentStanding,
          recheckWaiting,
          runPlacedAgent,
          keptModel,
          steerPlacedAgent,
          ...(mirror ? { mirror } : {}),
          ...(agentLog ? { agentLog } : {}),
          sharedJournal: Boolean(shared),
          ...(journalAdvanced ? { journalAdvanced } : {}),
          ...(localLog ? { localLog } : {}),
          ...(historyFill ? { historyFill } : {}),
          execution,
          watchers: 0,
          admissionPins: 0,
          idleCheck,
          followCheck,
          lastUsedAt: steadyNow(),
          promptIds,
          promptIndexReady: initiallyEmpty,
        };
        return opened;
      })().catch(async (error: unknown) => {
        retire();
        for (const step of undo.reverse()) {
          try {
            await step();
          } catch {}
        }
        if (harnessRef) await harnessRef.close(context).catch(() => undefined);
        else await storageRef?.close(context).catch(() => undefined);
        letGo();
        throw error;
      });
      generation = chat;
      chats.set(conversationId, chat);
      void chat.then((opened) => !opened.paused && followQueue(conversationId, opened), () => undefined);
      void evictIdleChats(conversationId);
    } else {
      void chat.then((opened) => {
        opened.lastUsedAt = steadyNow();
      }, () => undefined);
    }
    return chat;
  };

  const canEvictChat = (conversationId: string, chat: Chat): boolean =>
    chat.watchers === 0 &&
    chat.admissionPins === 0 &&
    !activeNow.has(conversationId) &&
    !heldRepliesHere.has(conversationId) &&
    !loginHolds.has(conversationId) &&
    !chat.mirror?.turnOpen() &&
    !chat.mirror?.hasPendingWork() &&
    (chat.mirror?.remoteTurns().length ?? 0) === 0 &&
    !chat.agentLog?.hasPendingWork();

  const pinChat = async <T>(chat: Chat, fn: () => Promise<T>): Promise<T> => {
    chat.admissionPins += 1;
    chat.lastUsedAt = steadyNow();
    try {
      return await fn();
    } finally {
      chat.admissionPins = Math.max(0, chat.admissionPins - 1);
    }
  };

  let evicting = false;
  const closeIdleChat = async (conversationId: string, pending: Promise<Chat>, chat: Chat): Promise<void> => {
    if (chats.get(conversationId) !== pending || !canEvictChat(conversationId, chat)) return;
    chats.delete(conversationId);
    let release!: () => void;
    const retiring = new Promise<void>((resolve) => {
      release = resolve;
    });
    retiringChats.set(conversationId, retiring);
    try {
      clearInterval(chat.idleCheck);
      clearInterval(chat.followCheck);
      chat.agentLog?.stop();
      await Promise.allSettled([
        chat.mirror?.stop(),
        chat.safeguardStream.stop(),
        chat.localLog?.stop(),
        chat.stream?.stop(),
      ]);
      await chat.harness.close(context).catch(() => undefined);
    } finally {
      release();
      if (retiringChats.get(conversationId) === retiring) retiringChats.delete(conversationId);
    }
  };

  const evictIdleChats = async (keepConversationId?: string): Promise<void> => {
    if (evicting || chats.size <= MAX_IDLE_RESIDENT_CHATS) return;
    evicting = true;
    try {
      const candidates: Array<{ id: string; pending: Promise<Chat>; chat: Chat }> = [];
      for (const [id, pending] of chats) {
        if (id === keepConversationId || activeNow.has(id) || heldRepliesHere.has(id) || loginHolds.has(id)) continue;
        const chat = await pending.catch(() => undefined);
        if (!chat || !canEvictChat(id, chat)) continue;
        candidates.push({ id, pending, chat });
      }
      if (candidates.length <= MAX_IDLE_RESIDENT_CHATS) return;
      candidates.sort((a, b) => a.chat.lastUsedAt - b.chat.lastUsedAt);
      let excess = candidates.length - MAX_IDLE_RESIDENT_CHATS;
      for (const candidate of candidates) {
        if (excess <= 0) break;
        if (!canEvictChat(candidate.id, candidate.chat)) continue;
        const inspection = await candidate.chat.harness.inspect(context).catch(() => undefined);
        if (!inspection || inspection.tasks.length > 0 || inspection.submissions.length > 0) continue;
        if (!canEvictChat(candidate.id, candidate.chat)) continue;
        await closeIdleChat(candidate.id, candidate.pending, candidate.chat);
        excess -= 1;
      }
    } finally {
      evicting = false;
    }
  };

  const history = async (chat: Chat, beforeEntryId?: number): Promise<{ entries: PiEntry[]; hasOlder: boolean }> => {
    const page = await chat.root.entries(
      beforeEntryId === undefined ? {} : { maxEntryId: (beforeEntryId - 1) as EntryId },
      HISTORY_PAGE,
      undefined,
      context,
    );
    const { entries, trimmed } = piEntriesForClients([...page.items].reverse() as unknown as PiEntry[], CLIENT_PAGE_BYTES);
    return { entries, hasOlder: page.next !== undefined || trimmed };
  };

  const eventsForClients = (events: readonly PiChatEvent[], chat: Chat): PiChatEvent[] =>
    piEventsForClients(
      events.map((event) => {
        if (event.type !== "snapshot") return event;
        const entries = piEntriesForClients(event.entries, CLIENT_PAGE_BYTES).entries;
        // What waits for its account isn't being worked on, and there is nothing to stop.
        return chat.paused ? { type: "snapshot", entries, tools: [], inbox: event.inbox } : { ...event, entries };
      }),
    );

  const attach = async (conversationId: string, chat: Chat, window?: ConversationWindow): Promise<ConversationEvents> => {
    const previous = chat.stream;
    const stream = await watchConversationEvents(chat.harness, chat.root, context, window);
    chat.stream = stream;
    stream.start(async (events) => {
      if (chat.stream !== stream) return;
      options.emit({ conversationId, events: eventsForClients(events, chat) });
    });
    if (previous) {
      options.emit({ conversationId, events: eventsForClients([stream.snapshot], chat) });
      await previous.stop().catch(() => undefined);
    }
    return stream;
  };

  const watch = async (conversationId: string): Promise<PiChatWatchResult> => {
    const chat = await open(conversationId);
    chat.lastUsedAt = steadyNow();
    const tailPending = chat.localLog?.hasPendingImport?.() === true;
    if (!tailPending) {
      await chat.localLog?.importNow().catch((error: unknown) => options.report(error));
    }
    chat.watchers += 1;
    try {
      if (tailPending) {
        const preview = chat.localLog?.readTailPreview?.(HISTORY_PAGE);
        const capped = preview ? piEntriesForClients(preview.entries, CLIENT_PAGE_BYTES) : { entries: [], trimmed: false };
        const held = usageLimitEvent(conversationId);
        if (held) options.emit({ conversationId, events: [held] });
        options.emit({ conversationId, events: [loginHoldEvent(conversationId)] });
        emitSafeguard(conversationId, await readSafeguardFold(chat.harness, chat.root.id, context));
        const attachAfterImport = async () => {
          chat.attachDeferred = undefined;
          if (chat.watchers > 0 && !chat.stream && chats.has(conversationId)) {
            const stream = await attach(conversationId, chat, { min: 8, max: 24 });
            const { entries } = await history(chat);
            options.emit({
              conversationId,
              events: eventsForClients([{ ...stream.snapshot, entries: mergePiEntries(entries, stream.snapshot.entries) }], chat),
            });
          }
        };
        chat.attachDeferred = attachAfterImport;
        const timer = setTimeout(() => {
          if (!chats.has(conversationId)) return;
          void chat.localLog
            ?.importNow()
            .then(() => chat.attachDeferred?.())
            .catch((error: unknown) => options.report(error));
        }, 25);
        timer.unref?.();
        return {
          snapshot: { type: "snapshot", entries: capped.entries, tools: [], inbox: [] },
          hasOlder: (preview?.hasOlder ?? true) || capped.trimmed,
          remote: chat.mirror?.remoteTurns() ?? [],
        };
      }
      const stream = await attach(conversationId, chat, { min: 8, max: 24 });
      const { entries, hasOlder } = await history(chat);
      const [snapshot] = eventsForClients([stream.snapshot], chat) as [PiChatWatchResult["snapshot"]];
      const held = usageLimitEvent(conversationId);
      if (held) options.emit({ conversationId, events: [held] });
      options.emit({ conversationId, events: [loginHoldEvent(conversationId)] });
      emitSafeguard(conversationId, await readSafeguardFold(chat.harness, chat.root.id, context));
      return {
        snapshot: { ...snapshot, entries: mergePiEntries(entries, snapshot.entries) },
        hasOlder,
        remote: chat.mirror?.remoteTurns() ?? [],
      };
    } catch (error) {
      // The window sees this watch fail and asks again; a watch it never got must not stay counted.
      await letGo(chat);
      throw error;
    }
  };

  const historyRecords = async (source: { harness: Chat["harness"]; root: Chat["root"] }) => {
    const records: CopiedMessage[] = [];
    await source.harness.commit(async (tx) => {
      let cursor: Parameters<typeof tx.scanEntries>[2];
      do {
        const page = await tx.scanEntries({ conversationId: source.root.id, order: "ascending" }, HISTORY_PAGE, cursor);
        for (const entry of page.items) {
          const { message } = copiedMessage(entry);
          if (message) records.push(message);
        }
        cursor = page.next;
      } while (cursor !== undefined);
    }, context);
    return records;
  };

  const batchEnds = (records: readonly CopiedMessage[], from: number): number[] => {
    const ends: number[] = [];
    let start = from;
    let bytes = 0;
    for (let at = from; at < records.length; at += 1) {
      const size = records[at]!.payloadJson.length;
      if (at > start && (at - start >= IMPORT_BATCH_ROWS || bytes + size > IMPORT_BATCH_BYTES)) {
        ends.push(at);
        start = at;
        bytes = 0;
      }
      bytes += size;
    }
    if (start < records.length) ends.push(records.length);
    return ends;
  };

  const appendHistory = async (
    journal: DesktopJournal,
    appendIdPrefix: string,
    records: readonly CopiedMessage[],
    ends = batchEnds(records, 0),
  ) => {
    for (const [index, end] of ends.entries()) {
      await journal.appendHistory!({ appendId: `${appendIdPrefix}:${index}`, records: records.slice(ends[index - 1] ?? 0, end) });
    }
  };

  const copyToAccount = async (journal: DesktopJournal, conversationId: string, fromConversationId: string, chat: Chat): Promise<number> => {
    const records = await historyRecords(chat);
    // An append id is refused with other records, so a copy that goes on repeats the batches it already sent as they were.
    const ends = await chat.harness.commit(async (tx) => {
      const copy = await tx.doc(AccountCopyDoc, chat.root.id);
      const sent = copy.to === conversationId ? copy.ends : [];
      copy.to = conversationId;
      copy.ends = [...sent, ...batchEnds(records, sent.at(-1) ?? 0)];
      if (copy.handedOver?.to !== conversationId || copy.handedOver.messages !== copy.ends.at(-1)) delete copy.handedOver;
      return copy.ends.slice();
    }, context);
    await appendHistory(journal, `import:${fromConversationId}`, records, ends);
    await chat.harness.commit(async (tx) => {
      const copy = await tx.doc(AccountCopyDoc, chat.root.id);
      if (copy.to === conversationId && copy.ends.length === ends.length) copy.handedOver = { to: conversationId, messages: ends.at(-1) ?? 0 };
    }, context);
    return records.length;
  };

  const importLocal = async (conversationId: string, fromConversationId: string): Promise<PiChatImportLocalResult> => {
    if (!fromConversationId.startsWith("local_") || conversationId.startsWith("local_")) {
      throw new Error("Only a chat kept on this computer can be copied to your account.");
    }
    const journal = options.journal?.(conversationId);
    if (!journal?.appendHistory) throw new Error("Sign in to sync this chat.");
    const chat = await open(fromConversationId);
    const answering = (await chat.harness.snapshot(LiveDoc, chat.root.id, context))?.run !== undefined;
    const copied = await chat.harness.snapshot(AccountCopyDoc, chat.root.id, context);
    const sent = copied?.to === conversationId ? copied.ends.at(-1) : undefined;
    if (answering && sent !== undefined) return { imported: sent, answering };
    return { imported: await copyToAccount(journal, conversationId, fromConversationId, chat), answering };
  };

  /**
   * Of these local chats, each that went to a chat of the account signed in now, and that one. All of it: every batch
   * noted arrived. What its own schedules added since isn't there, and doesn't keep them from following it.
   */
  const copiedChats = async (conversationIds: readonly string[]): Promise<Record<string, string>> => {
    const copied: Record<string, string> = {};
    const account = options.account?.() ?? null;
    if (!account) return copied;
    for (const id of conversationIds) {
      if (!options.mayFollowCopy?.(id) || !existsSync(path.join(directory, fileName(id)))) continue;
      const chat = await open(id);
      const { to, ends = [] } = (await chat.harness.snapshot(AccountCopyDoc, chat.root.id, context)) ?? {};
      if (!to || (await ownerIndex())[to]?.owner !== account) continue;
      if (options.gotBatches?.(id, to, ends.length)) copied[id] = to;
    }
    return copied;
  };

  const welcome = async (conversationId: string, rawGuide?: unknown): Promise<PiChatWelcomeResult> => {
    const guide = parseInstallGuide(rawGuide);
    if (!conversationId.startsWith("local_")) return { seeded: false };
    const chat = await open(conversationId);
    await chat.localLog?.importNow().catch((error: unknown) => options.report(error));
    const seeded = await chat.harness.commit(async (tx) => {
      if ((await tx.scanEntries({ conversationId: chat.root.id, order: "descending" }, 1)).items.length > 0) return false;
      if ((await tx.doc(LiveDoc, chat.root.id)).run !== undefined) return false;
      if ((await tx.doc(InboxDoc, chat.root.id)).items.length > 0) return false;
      await tx.appendEntry(chat.root.id, { kind: "pi.assistant", model: [welcomeAssistantMessage(Date.now(), { version: WELCOME_VERSION, ...(guide ? { guide } : {}) }) as Message] });
      return true;
    }, context);
    return { seeded };
  };

  const linkedFiles = async (conversationId: string): Promise<{ paths: string[] }> => {
    const chat = await open(conversationId);
    const page = await chat.root.entries({}, LINKED_FILE_ENTRIES, undefined, context);
    const texts: string[] = [];
    for (const entry of page.items as unknown as PiEntry[]) {
      const message = entry.model?.[0];
      if (entry.kind === "pi.assistant" && message?.role === "assistant") texts.push(piMessageText(message));
    }
    for (const agent of await chat.agentRecords(context)) texts.push(...agent.assistantMessages);
    return { paths: [...new Set(texts.flatMap((text) => extractLocalFileLinkPaths(text)))] };
  };

  const follow = async (conversationId: string): Promise<void> => {
    await open(conversationId);
  };

  const letGo = async (chat: Chat): Promise<void> => {
    if (chat.watchers === 0) return;
    chat.watchers -= 1;
    if (chat.watchers > 0) return;
    const stream = chat.stream;
    chat.stream = undefined;
    await stream?.stop().catch(() => undefined);
    void evictIdleChats();
  };

  const unwatch = async (conversationId: string): Promise<void> => {
    const chat = await chats.get(conversationId);
    if (chat) await letGo(chat);
  };

  const ensurePromptIndex = (chat: Chat): Promise<void> => {
    if (chat.promptIndexReady) return Promise.resolve();
    return (chat.promptIndexLoading ??= (async () => {
      let cursor: Cursor | undefined;
      do {
        const page = await chat.root.entries({ order: "ascending" }, PROMPT_SCAN_PAGE, cursor, context);
        for (const entry of page.items) {
          if (entry.kind !== "pi.user") continue;
          const content = (entry.model?.[0] as { content?: unknown } | undefined)?.content;
          if (!Array.isArray(content)) continue;
          for (const part of content) {
            const id = (part as { stella?: { clientMsgId?: unknown } } | null)?.stella?.clientMsgId;
            if (typeof id === "string" && id) chat.promptIds.add(id);
          }
        }
        cursor = page.next;
      } while (cursor !== undefined);
      chat.promptIndexReady = true;
    })().finally(() => {
      chat.promptIndexLoading = undefined;
    }));
  };

  const transcriptHasPrompt = async (chat: Chat, clientMsgId: string): Promise<boolean> => {
    if (chat.promptIds.has(clientMsgId)) return true;
    if (chat.promptIndexReady) return false;
    await ensurePromptIndex(chat);
    return chat.promptIds.has(clientMsgId);
  };
  const caughtUp = async (chat: Chat): Promise<boolean> => {
    let whole = true;
    await chat.localLog?.importNow().catch((error: unknown) => {
      whole = false;
      options.report(error);
    });
    if (chat.attachDeferred) {
      await chat.attachDeferred().catch((error: unknown) => options.report(error));
    }
    if (chat.historyFill) await chat.historyFill;
    if (!chat.mirror || !chat.sharedJournal) return whole;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const imported = await Promise.race([
      chat.mirror.importNow().then(
        () => true,
        (error: unknown) => {
          options.report(error);
          return false;
        },
      ),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), JOURNAL_CATCH_UP_MS);
      }),
    ]);
    clearTimeout(timer);
    // Nothing is answered from what was erased while it is being taken out.
    await chat.mirror.cleaned();
    return whole && imported;
  };

  const answerKept = async (conversationId: string, chat: Pick<Chat, "harness" | "root">, all = false): Promise<void> => {
    const waiting = (items: readonly { mode: string; onAbort?: string }[]) => items.some((item) => item.mode !== "write" && (all || item.onAbort === "keep"));
    if (!waiting((await chat.harness.snapshot(InboxDoc, chat.root.id, context))?.items ?? [])) return;
    if ((await chat.harness.snapshot(LiveDoc, chat.root.id, context))?.run) return;
    await followPickedModel(chat);
    if ((await brainHost(conversationId)) !== null) return;
    // Checked and admitted in one commit: a withdraw or another run in between must not leave a continue that
    // answers nothing new (pi admits one on an idle chat with an empty inbox).
    await chat.harness.commit(async (tx) => {
      if ((await tx.doc(LiveDoc, chat.root.id)).run !== undefined) return undefined;
      if (!waiting((await tx.doc(InboxDoc, chat.root.id)).items)) return undefined;
      try {
        await chat.root.admit(tx, { type: "continue" });
      } catch (error) {
        if (!(error instanceof ConversationBusy)) throw error;
      }
      return undefined;
    }, context);
  };

  const untilPlaced = async (
    conversationId: string,
    chat: Chat,
    submission: Submission,
  ): Promise<"placed" | "withdrawn" | "elsewhere"> => {
    for (;;) {
      const record = await submission.status(context);
      if (record.type !== "input") return "placed";
      if (record.status === "placed" || record.status === "done") return "placed";
      if (record.status === "unanswered") return record.entry === undefined ? "withdrawn" : "placed";
      if ((await brainHost(conversationId)) !== null) {
        const withdrawn = await submission.abort(context);
        if (withdrawn === "aborted") return "elsewhere";
        continue;
      }
      await answerKept(conversationId, chat);
      await new Promise((resolve) => setTimeout(resolve, REPORT_PLACED_POLL_MS));
    }
  };

  const followLocale = async (chat: Chat, locale: string | undefined) => {
    if (!locale || chat.locale === locale) return;
    const storedLocale = (await chat.harness.snapshot(LocaleDoc, chat.root.id, context))?.locale;
    if (storedLocale !== locale) {
      await chat.harness.commit(async (tx) => {
        (await tx.doc(LocaleDoc, chat.root.id)).locale = locale;
        return undefined;
      }, context);
    }
    chat.locale = locale;
  };

  const submit = async (
    conversationId: string,
    requestId: string,
    content: UserInput,
    sent: { locale?: string; followSender?: boolean; failover?: boolean; timezone?: string; tellUnplaced?: boolean } = {},
  ) => {
    if (!sent.followSender) {
      const placement = await brainPlacement(conversationId);
      if (!placement.here) throw new Error(elsewhere(placement));
    } else if (sent.failover) {
      const refused = await failOverHere(conversationId);
      if (refused) throw Object.assign(new Error(elsewhere(refused)), { code: PI_BRAIN_ELSEWHERE_CODE });
    }
    if (await waitsForItsAccount(conversationId)) {
      // A new message from a different signed-in account can start fresh in a private chat,
      // never continue the previous work (including while nobody is signed in).
      const account = options.signedInAs?.();
      if (!conversationId.startsWith("local_") || !account) throw new Error("Sign back in to the account that started this work to continue it.");
      const left = await openAsItIs(conversationId);
      if (left.paused) await endUnfinished(left.harness, left.root, context, "account-change");
      await noteLocalWork(conversationId, account);
      options.workAccounts?.note(conversationId, account);
      options.goesOn?.();
    }
    const chat = await open(conversationId);
    return await pinChat(chat, async () => {
      const stopped = new AbortController();
      const waiting = waitingSends.get(conversationId) ?? new Set<AbortController>();
      waitingSends.set(conversationId, waiting.add(stopped));
      try {
        await raceAbort(followPickedModel(chat), stopped.signal);
      } finally {
        waiting.delete(stopped);
        if (waiting.size === 0 && waitingSends.get(conversationId) === waiting) waitingSends.delete(conversationId);
      }
      chat.refreshTools();
      await followLocale(chat, sent.locale);
      const placed = await takeUpWork(conversationId, chat, "person");
      try {
        await beginWork(conversationId);
        await caughtUp(chat);
        if (sent.followSender && (await transcriptHasPrompt(chat, requestId))) {
          return { submissionId: null, alreadyAnswered: true };
        }
        await afterStop(chat.harness, chat.root, context);
        const known = await submissionOf(chat, requestId);
        if (known?.type === "input" && withdrawnInput(known)) {
          if (sent.tellUnplaced) tellUnplaced(conversationId, requestId, known);
          return { submissionId: null, withdrawn: true as const };
        }
        if (known) {
          void tellSendResult(conversationId, chat, known).catch(options.report);
          return { submissionId: known.id, replayed: true as const };
        }
        const input = await withQueuedPlace(chat, await withClockStamp(chat.root, content, sent.timezone));
        // A Stop (or any abort) of the run this message waits behind keeps it queued, and the run after answers it:
        // the default ("withdraw") settled it unanswered without a word, so the sender saw it as sent forever.
        const submission = await chat.root.submit(
          { type: "input", content: input, requestId, whenBusy: "steer", onAbort: "keep" },
          context,
        );
        return { submissionId: submission.id };
      } finally {
        placed();
      }
    }).finally(() => begunAt.delete(conversationId));
  };

  const submissionOf = (chat: Chat, requestId: string): Promise<SubmissionRecord | undefined> =>
    chat.harness.commit((tx) => tx.submissionByRequest(chat.root.id, requestId), context);

  const withdrawnInput = (record: SubmissionRecord): boolean => record.status === "unanswered" && record.entry === undefined;

  // A person's own send (a window's `local-<uuid>`, a device's message id); Stella's own inputs (agent-msg:…,
  // agent-report:…, schedule:…, journal:…) all carry a scheme.
  const userSend = (requestId: string | undefined): requestId is string => requestId !== undefined && !requestId.includes(":");

  const visibleReply = async (chat: Chat, requestId: string, input: EntryId, answer: EntryId) => {
    let sequence: number | undefined;
    let cursor: Cursor | undefined;
    do {
      const page = await chat.root.entries({ minEntryId: input, maxEntryId: answer }, 32, cursor, context);
      for (const entry of page.items as unknown as PiEntry[]) {
        if (reactionEntryData(entry)?.clientMsgId === requestId) return { status: "answered" } as const;
        const said = entry.model?.[0];
        if (entry.kind !== "pi.assistant" || said?.role !== "assistant" || said.stella?.hidden) continue;
        if (said.stopReason !== "toolUse" && said.stopReason !== "stop" && said.stopReason !== "length") continue;
        if (said.voiceSession || "reminder" in said || "welcome" in said || "viewRestore" in said) continue;
        const { text, reactions } = splitMessageReplyRefs(said);
        if (!text) {
          if (!reactions.length) continue;
          sequence ??= (await chat.harness.snapshot(StellaMessageIdsDoc, chat.root.id, context))?.ids[requestId];
          if (!reactions.some((reaction) => reaction.sequence === sequence)) continue;
        }
        const answeredBy = answerEngineOf(said);
        return { status: "answered", ...(answeredBy ? { answeredBy } : {}) } as const;
      }
      cursor = page.next;
    } while (cursor !== undefined);
    return undefined;
  };

  const tellSendResult = async (conversationId: string, chat: Chat, record: SubmissionRecord): Promise<void> => {
    if (record.type !== "input" || !userSend(record.requestId)) return;
    const requestId = record.requestId;
    const tell = (result: PiSendResult) => options.emit({ conversationId, events: [{ type: "send_settled", requestId, result }] });
    if (record.status === "done") {
      const page = await chat.root.entries({ minEntryId: record.answer, maxEntryId: record.answer }, 1, undefined, context);
      const message = (page.items[0] as unknown as PiEntry | undefined)?.model?.[0];
      if (message?.role !== "assistant") return;
      if (message.stopReason !== "stop" && message.stopReason !== "length") return;
      if (message.stella?.hidden || !splitMessageReplyRefs(message).text) {
        const visible = await visibleReply(chat, requestId, record.entry, record.answer);
        if (visible) return tell(visible);
        return tell({ status: "no_reply", reason: message.stella?.hidden || piMessageText(message).trim() ? "hidden" : "empty" });
      }
      const answeredBy = answerEngineOf(message);
      tell({ status: "answered", ...(answeredBy ? { answeredBy } : {}) });
    } else if (record.status === "unanswered" && !chat.mirror?.handedOn(requestId)) {
      if (record.reason === "aborted" || record.reason === "withdrawn") tell({ status: "cancelled" });
      else if (record.entry !== undefined) {
        tell({
          status: "unanswered",
          reason: record.reason,
          ...(typeof record.detail === "string" ? { detail: record.detail } : {}),
        });
      }
    }
  };

  const unplacedMessage = (record: SubmissionRecord): string => {
    if (record.status !== "unanswered") return "It was taken back before Stella read it.";
    const told = (record.detail as { message?: unknown } | undefined)?.message;
    if (typeof told === "string" && told) return told;
    return record.reason === "run_failed"
      ? "The reply before it failed, so Stella never read this message."
      : "It was taken back before Stella read it.";
  };

  // A send this computer took but that ends without ever reaching the transcript tells the window that sent it, which
  // then shows it as not sent (Retry / Remove) instead of a bubble waiting for a reply that never comes.
  const tellUnplaced = (conversationId: string, requestId: string, record: SubmissionRecord): void => {
    options.emit({
      conversationId,
      events: [{ type: "send_failed", requestId, message: unplacedMessage(record) }],
    });
  };

  const recordNotTaken = async (conversationId: string, requestId: string, message: string): Promise<void> => {
    if (!userSend(requestId)) return;
    const chat = await open(conversationId);
    await chat.harness.commit(async (tx) => {
      if (await tx.submissionByRequest(chat.root.id, requestId)) return undefined;
      await tx.createSubmission({
        type: "input",
        status: "unanswered",
        conversationId: chat.root.id,
        requestId,
        reason: NOT_TAKEN_ELSEWHERE,
        detail: { message },
      });
      return undefined;
    }, context);
  };

  const chatGone = async (conversationId: string): Promise<boolean> =>
    !chats.has(conversationId) && !(await stat(path.join(directory, fileName(conversationId))).catch(() => undefined));

  const sendStatus = async (conversationId: string, requestId: string): Promise<PiChatSendStatus> => {
    if (await chatGone(conversationId)) return { status: "gone" };
    const chat = await open(conversationId);
    const settled = await caughtUp(chat);
    const relay = chat.mirror?.relayState(requestId);
    if (relay === "failed") return { status: "unplaced", message: RELAY_FAILED_TEXT };
    if (relay === "relaying") return { status: "pending" };
    if (await transcriptHasPrompt(chat, requestId)) return { status: "journaled" };
    const record = await submissionOf(chat, requestId);
    if (record?.type !== "input") return { status: "unknown", settled };
    if (record.status === "queued") return { status: "pending" };
    if (withdrawnInput(record)) return { status: "unplaced", message: unplacedMessage(record) };
    return { status: "journaled" };
  };

  // A send no one can account for is shut out here before it can be sent again: once this record stands, the original
  // can't be admitted under its id, and the window may offer it under a new one.
  const sendFence = async (conversationId: string, requestId: string): Promise<PiChatSendStatus> => {
    const known = await sendStatus(conversationId, requestId);
    if (known.status !== "unknown" || known.settled !== true) return known;
    await recordNotTaken(conversationId, requestId, PI_CHAT_UNCONFIRMED_SEND);
    return await sendStatus(conversationId, requestId);
  };

  // This computer no longer runs the chat: a send it still holds can't be answered here, and the computer that runs it
  // never got it. Take it back, so its window shows it as not sent and Retry sends it to where Stella runs now.
  const releaseQueuedSends = async (chat: Chat): Promise<void> => {
    const items = (await chat.harness.snapshot(InboxDoc, chat.root.id, context))?.items ?? [];
    for (const item of items) {
      if (item.mode === "write") continue;
      const record = await chat.harness.commit((tx) => tx.submission(item.id), context);
      if (record?.type === "input" && record.status === "queued" && userSend(record.requestId)) {
        await chat.harness.abortSubmission(item.id, context, chat.root.id);
      }
    }
  };

  // Input left queued once a run is gone (a stopped run keeps the sends and reports behind it, submitted with
  // `onAbort: "keep"`; a failed run keeps them under pi's `afterFailedRun: "keep"`) has nothing that starts a run for it,
  // so it waited, shown as sent, until the next message. Answer it as soon as the run ends, whatever ended it, and once
  // when the chat opens (a run can end while nothing watches). A user's send that settles unplaced tells its window.
  const followQueue = (conversationId: string, chat: Chat): void => {
    const rootId = chat.root.id;
    const kinds = new Set<string>([LiveDoc.definition.kind, InboxDoc.definition.kind]);
    let checking = false;
    let again = false;
    const check = async (): Promise<void> => {
      const items = (await chat.harness.snapshot(InboxDoc, rootId, context))?.items ?? [];
      if (!items.some((item) => item.mode !== "write")) return;
      if ((await chat.harness.snapshot(LiveDoc, rootId, context))?.run) return;
      if ((await brainHost(conversationId)) !== null) {
        await releaseQueuedSends(chat);
        return;
      }
      await answerKept(conversationId, chat, true);
    };
    const schedule = (): void => {
      if (checking) {
        again = true;
        return;
      }
      checking = true;
      void (async () => {
        try {
          do {
            again = false;
            await check();
          } while (again);
        } catch (error) {
          options.report(error);
        } finally {
          checking = false;
        }
      })();
    };
    try {
      chat.harness.observeCommits({
        advance: (publication) => {
          let touched = false;
          for (const change of publication.changes) {
            if (change.type === "submission") {
              const record = change.value;
              if (record.conversationId === rootId && (record.status === "done" || record.status === "unanswered")) {
                void tellSendResult(conversationId, chat, record).catch(options.report);
              }
              if (
                record.conversationId === rootId &&
                record.type === "input" &&
                withdrawnInput(record) &&
                record.status === "unanswered" &&
                record.reason !== "withdrawn" &&
                record.reason !== NOT_TAKEN_ELSEWHERE &&
                userSend(record.requestId)
              ) {
                tellUnplaced(conversationId, record.requestId, record);
              }
            } else if (change.type === "document" && change.conversationId === rootId && kinds.has(change.record.kind)) {
              touched = true;
            }
          }
          if (touched) schedule();
        },
        end: () => undefined,
      });
    } catch (error) {
      options.report(error);
      return;
    }
    schedule();
  };

  const interruptRootTurns = (conversationId: string) => () => {
    const interrupts = cliEngines.map((engine) => engine.rootTurns(conversationId));
    return () => {
      for (const interrupt of interrupts) interrupt();
    };
  };

  const withdraw = async (conversationId: string, requestId: string): Promise<P2pTurnWithdrawn> => {
    const chat = await open(conversationId);
    return await pinChat(chat, async () => {
      await caughtUp(chat);
      for (;;) {
        const record = await submissionOf(chat, requestId);
        if (!record) {
          if (await transcriptHasPrompt(chat, requestId)) return { state: "finished" };
          const refused = await chat.harness.commit(async (tx) => {
            if (await tx.submissionByRequest(chat.root.id, requestId)) return false;
            await tx.createSubmission({ type: "input", status: "unanswered", conversationId: chat.root.id, requestId, reason: "withdrawn" });
            return true;
          }, context);
          if (refused) return { state: "withdrawn" };
          continue;
        }
        if (record.type !== "input") return { state: "finished" };
        if (record.status === "queued") {
          if ((await chat.harness.abortSubmission(record.id, context, chat.root.id)) === "aborted") return { state: "withdrawn" };
          continue;
        }
        if (record.status === "placed") {
          await modelsSettled(chat);
          const stopped = await stopPromptTurn(chat.harness, chat.root, record.entry, context, interruptRootTurns(conversationId));
          if (!stopped) return { state: "finished" };
          if ((await brainHost(conversationId)) === null) await answerKept(conversationId, chat, true);
          return { state: "stopped" };
        }
        return { state: withdrawnInput(record) ? "withdrawn" : "finished" };
      }
    });
  };

  const withQueuedPlace = async (chat: Chat, input: UserInput): Promise<UserInput> => {
    if ((await chat.harness.snapshot(LiveDoc, chat.root.id, context))?.run === undefined) return input;
    const latest = (await chat.root.entries({}, 1, undefined, context)).items[0];
    return latest ? (withSentAfterEntry(input as Parameters<typeof withSentAfterEntry>[0], latest.id) as UserInput) : input;
  };

  const presence = desktopPresenceSource(options.siteAuth, options.account ? () => options.account!() : undefined);
  let notedWriting: Promise<unknown> = Promise.resolve();
  const stellaUpdates = createStellaUpdateNotes({
    dataDir: options.dataDir,
    computer: () => ({ name: options.computerName ?? "this computer", ...(options.deviceId ? { deviceId: options.deviceId } : {}) }),
    report: options.report,
  });

  const withClockStamp = async (root: Conversation, content: UserInput, timezone?: string, background = false): Promise<UserInput> => {
    const [stamp, away, updates] = await Promise.all([
      clockStamp(root, Date.now(), timezone, context).catch((error: unknown) => {
        options.report(error);
        return undefined;
      }),
      background ? presence().then((current) => presenceAwayLine(current, Date.now()), () => undefined) : undefined,
      stellaUpdates.forInput(root, context).catch((error: unknown) => {
        options.report(error);
        return [];
      }),
    ]);
    const facts = [stamp, ...updates.map(wrapSystemReminder), away ? wrapSystemReminder(away) : undefined].filter(
      (text): text is string => text !== undefined,
    );
    if (facts.length === 0) return content;
    const hidden = facts.map((text): TextContent & { stella: { hidden: true } } => ({ type: "text", text, stella: { hidden: true } }));
    return typeof content === "string" ? [{ type: "text", text: content }, ...hidden] : [...content, ...hidden];
  };

  const safeguardInfoOf = (blocked: AssistantMessage): SafeguardBlockInfo => {
    const model = safeguardModelLabel(blocked.responseModel, blocked.model);
    const opus = isOpusModel(blocked.responseModel, blocked.model);
    const anthropicOpus = () =>
      models
        .getModels("anthropic")
        .map((candidate) => candidate.id)
        .filter((id) => /^claude-opus-/.test(id))
        .sort()
        .at(-1);
    const switchTo = opus
      ? undefined
      : blocked.provider === CLAUDE_CODE_PROVIDER_ID
        ? { pick: `${CLAUDE_CODE_PROVIDER_ID}/opus`, label: "Opus" }
        : blocked.provider === "anthropic" && anthropicOpus()
          ? { pick: `anthropic/${anthropicOpus()}`, label: safeguardModelLabel(anthropicOpus()) ?? "Opus" }
          : undefined;
    return { ...(model ? { model } : {}), ...(switchTo ? { switchTo } : {}) };
  };

  const emitSafeguard = (conversationId: string, fold: SafeguardFold) =>
    options.emit({ conversationId, events: [{ type: "safeguard", notice: safeguardNotice(fold) }] });

  const noteSafeguard = async (
    conversationId: string,
    chat: Pick<Chat, "harness" | "root">,
    events: readonly SafeguardEvent[],
  ): Promise<void> => {
    const { fold, changed } = await noteSafeguardEvents(chat.harness, chat.root.id, events, context);
    if (changed) emitSafeguard(conversationId, fold);
  };

  const continueOnModel = async (
    chat: Pick<Chat, "harness" | "root">,
    choice: { requestId: string; pick: string; label: string },
  ): Promise<void> => {
    if (!options.setStellaModel) throw new Error("This computer can't switch the model from here.");
    await options.setStellaModel(choice.pick);
    await followPickedModel(chat);
    await noteInTimeline(chat.harness, chat.root, { state: "switched", requestId: choice.requestId, label: choice.label }, context);
    const hidden: TextContent & { stella: { hidden: true } } = {
      type: "text",
      text: SAFEGUARD_CONTINUE_PROMPT,
      stella: { hidden: true },
    };
    await chat.root.submit(
      { type: "input", content: [hidden], whenBusy: "followUp", requestId: `safeguard:${choice.requestId}:continue` },
      context,
    );
  };

  const applySafeguardCard = async (
    conversationId: string,
    chat: Pick<Chat, "harness" | "root">,
    card: SafeguardCard,
    record: { seq: number; ownPrompts: EntryId[]; own: boolean },
  ): Promise<void> => {
    if (card.state === "removed") {
      const targets = await entriesOfJournalSpan(
        chat.harness,
        chat.root,
        { fromSeq: card.fromSeq, toSeq: card.toSeq, ownPrompts: record.ownPrompts },
        context,
      );
      await removeFromContext(chat.harness, chat.root, { requestId: card.requestId, targets }, context);
      return;
    }
    if (card.state === "cleared") {
      await clearContext(chat.harness, chat.root, { requestId: card.requestId, journalCheckpoint: record.seq }, context);
      return;
    }
    if (!record.own) return;
    // The journal calls this during open, before there is a Chat to pin.
    await beginWork(conversationId);
    try {
      await continueOnModel(chat, card);
    } finally {
      begunAt.delete(conversationId);
    }
  };

  const resolveSafeguard = async (conversationId: string, action: SafeguardAction): Promise<{ ok: true }> => {
    const chat = await open(conversationId);
    const requestId = randomUUID();
    if (!conversationId.startsWith("local_") && options.safeguards && chat.mirror) {
      await chat.mirror.delivered(JOURNAL_CATCH_UP_MS);
      await options.safeguards.resolve({ conversationId, action, requestId });
      await chat.mirror.importNow();
      return { ok: true };
    }
    const base = { type: SAFEGUARD_CARD_TYPE, requestId };
    if (action === "remove") {
      const targets = await entriesSinceLastReply(chat.harness, chat.root, context);
      await removeFromContext(chat.harness, chat.root, { requestId, targets }, context);
      await noteSafeguard(conversationId, chat, [
        { e: "card", card: { ...base, state: "removed", fromSeq: 0, toSeq: 0, turnIds: [] } },
      ]);
      return { ok: true };
    }
    if (action === "clear") {
      await clearContext(chat.harness, chat.root, { requestId }, context);
      await noteSafeguard(conversationId, chat, [{ e: "card", card: { ...base, state: "cleared" } }]);
      return { ok: true };
    }
    const block = (await readSafeguardFold(chat.harness, chat.root.id, context)).block;
    if (!block?.switchTo) throw new Error("There is no other model to continue with here.");
    await noteSafeguard(conversationId, chat, [
      { e: "card", card: { ...base, state: "switched", turnId: block.turnId, ...block.switchTo } },
    ]);
    const { switchTo } = block;
    await pinChat(chat, async () => {
      await beginWork(conversationId);
      await continueOnModel(chat, { requestId, ...switchTo });
    });
    begunAt.delete(conversationId);
    return { ok: true };
  };

  const handoverWindowOf = (model: ModelRef, role: "orchestrator" | "worker"): number =>
    onCliEngine(model)
      ? (cliEngineOf(model.provider)?.handoverWindow(model.modelId, role) ?? 0)
      : (models.getModel(model.provider, model.modelId)?.contextWindow ?? 0);

  type Following = Pick<Chat, "harness" | "root"> & Partial<Pick<Chat, "mirror">>;

  const modelFollows = new WeakMap<object, Promise<void>>();
  const followPickedModel = (chat: Following): Promise<void> => {
    const next = (modelFollows.get(chat.root) ?? Promise.resolve()).catch(() => undefined).then(() => followPickedModelNow(chat));
    modelFollows.set(chat.root, next);
    return next;
  };

  const followPickedModelNow = async (chat: Following): Promise<void> => {
    const adopted = await chat.mirror?.adoptCheckpoint().catch((error: unknown) => {
      options.report(error);
      return false;
    });
    if (adopted) console.info("[pi-chat] took another computer's context checkpoint", { conversationId: chat.root.id });
    const model = await pickedModel();
    const agentDoc = await chat.harness.snapshot(AgentDoc, chat.root.id, context);
    const thinkingLevel = options.thinkingLevel?.() ?? "off";
    const moved = !sameBaseModel(agentDoc?.model, model);
    const adopt = () =>
      chat.root.configure({ model, thinkingLevel, ...(moved ? { extensions: orchestratorAgent(model).extensions } : {}) }, context);
    if (moved) {
      const window = handoverWindowOf(model, "orchestrator");
      const fit = await fitForHandover({ harness: chat.harness, conversation: chat.root, window, context, adopt, report: options.report }).catch(
        (error: unknown) => options.report(error),
      );
      if (fit) console.info("[stella-handover]", { from: agentDoc?.model, to: model, ...fit });
    }
    if (moved || agentDoc?.model?.modelId !== model.modelId || (agentDoc?.thinkingLevel ?? "off") !== thinkingLevel) {
      await adopt();
    }
  };

  const modelsSettled = (chat: Chat, ms = MODELS_READY_WAIT_MS): Promise<void> =>
    within(chat.modelsReady, ms, "models not ready").catch(() => undefined);

  const ready = async (conversationId: string): Promise<Chat> => {
    const chat = await open(conversationId);
    await chat.localLog?.importNow().catch((error: unknown) => options.report(error));
    await ensureModel((await chat.root.agent(context)).model);
    await modelsSettled(chat);
    chat.refreshTools();
    if (!conversationId.startsWith("local_")) (await takeUpWork(conversationId, chat, "stella"))();
    await beginWork(conversationId);
    return chat;
  };

  const placements = new Map<string, Placement>();
  /** Sends still waiting for their model (a new install's first lookup, a session through an outage): Stop ends them. */
  const waitingSends = new Map<string, Set<AbortController>>();
  type Placement = { chat?: Chat; submission?: Submission; canceled?: true };

  const stopPlacement = async ({ chat, submission }: Placement) => {
    if (!chat || !submission) return;
    const withdrawn = await chat.harness.abortSubmission(submission.id, context, chat.root.id);
    if (withdrawn === "already_placed") await stopStella(chat.harness, chat.root, context, "unknown");
  };

  const automation = async (
    conversationId: string,
    turn: {
      requestId: string;
      prompt: string;
      content?: UserInput;
      visible: boolean;
      rejectIfBusy?: boolean;
      steers?: boolean;
      placementRunId?: string;
      failover?: boolean;
      brainEpoch?: number;
      model?: string;
      observe?: (events: PiChatEvent[]) => void;
      background?: boolean;
      locale?: string;
      /** Whose schedule this is. */
      workAccount?: string;
    },
  ): Promise<
    | { status: "ok"; finalText: string }
    | { status: "busy" | "error"; finalText: ""; error: string; code?: typeof PI_BRAIN_ELSEWHERE_CODE }
  > => {
    const { observe, placementRunId } = turn;
    if (!placementRunId) {
      const where = await brainPlacement(conversationId);
      if (!where.here) {
        return { status: "error", finalText: "", error: elsewhere(where), code: PI_BRAIN_ELSEWHERE_CODE };
      }
    } else if (turn.failover) {
      const refused = await failOverHere(conversationId, turn.brainEpoch);
      if (refused) return { status: "error", finalText: "", error: elsewhere(refused), code: PI_BRAIN_ELSEWHERE_CODE };
    }
    const placement: Placement = {};
    if (placementRunId) placements.set(placementRunId, placement);
    let placed = () => {};
    try {
      const chat = await open(conversationId);
      return await pinChat(chat, async () => {
        await modelsSettled(chat);
        chat.refreshTools();
        await followLocale(chat, turn.locale);
        const byPerson = !turn.background && (turn.visible || turn.requestId.startsWith("voice:"));
        const refused = await takeUpWork(conversationId, chat, byPerson ? "person" : "stella", turn.workAccount).then(
          (release) => void (placed = release),
          (error: unknown) => (error instanceof Error ? error.message : String(error)),
        );
        if (refused !== undefined) return { status: "error" as const, finalText: "" as const, error: refused };
        await beginWork(conversationId);
        placement.chat = chat;
        const unswitched = turn.model
          ? await pickStellaModel(conversationId, turn.model).then(
              () => undefined,
              (error: unknown) =>
                `[Your switch to "${turn.model}" didn't take here (${error instanceof Error ? error.message : String(error)}), so you carry on on this computer's current model. Tell the user if it matters.]`,
            )
          : undefined;
        const observer = observe
          ? await watchConversationEvents(chat.harness, chat.root, context, { min: 4, max: 16 })
          : undefined;
        observer?.start(async (events) => observe?.(events));
        try {
          return await automationTurn(conversationId, chat, unswitched ? withHiddenNote(turn, unswitched) : turn);
        } finally {
          await observer?.stop().catch(() => undefined);
        }
      });
    } finally {
      placed();
      begunAt.delete(conversationId);
      if (placementRunId && placements.get(placementRunId) === placement) placements.delete(placementRunId);
    }
  };

  const withHiddenNote = <T extends { prompt: string; content?: UserInput; visible: boolean }>(turn: T, note: string): T => {
    const noted = { type: "text", text: note, stella: { hidden: true } } as TextContent;
    const content: UserInput =
      turn.content ??
      (turn.visible ? turn.prompt : [{ type: "text", text: turn.prompt, stella: { hidden: true } } as TextContent]);
    return { ...turn, content: typeof content === "string" ? [{ type: "text", text: content }, noted] : [...content, noted] };
  };

  const joinedLater = async (chat: Chat, message: EntryId, answer: EntryId): Promise<boolean> => {
    let cursor: Cursor | undefined;
    do {
      const page = await chat.root.entries({ minEntryId: message, maxEntryId: answer }, 100, cursor, context);
      const later = (page.items as unknown as PiEntry[]).some((entry) => {
        const said = entry.model?.[0];
        return entry.id !== message && said?.role === "user" && !piUserHidden(said as PiUserMessage);
      });
      if (later) return true;
      cursor = page.next;
    } while (cursor !== undefined);
    return false;
  };

  const automationTurn = async (
    conversationId: string,
    chat: Chat,
    turn: {
      requestId: string;
      prompt: string;
      content?: UserInput;
      visible: boolean;
      rejectIfBusy?: boolean;
      steers?: boolean;
      placementRunId?: string;
      background?: boolean;
    },
  ): Promise<{ status: "ok"; finalText: string } | { status: "busy" | "error"; finalText: ""; error: string }> => {
    await caughtUp(chat);
    await followPickedModel(chat);
    const placement = turn.placementRunId ? placements.get(turn.placementRunId) : undefined;
    if (placement?.canceled) return { status: "error", finalText: "", error: "Canceled." };
    let submission;
    const content: UserInput =
      turn.content ??
      (turn.visible ? turn.prompt : [{ type: "text", text: turn.prompt, stella: { hidden: true } } as TextContent]);
    const stamped = await withClockStamp(chat.root, content, undefined, turn.background === true);
    const input = turn.steers && turn.visible && !turn.background ? await withQueuedPlace(chat, stamped) : stamped;
    const keptOnStop = turn.placementRunId !== undefined && turn.steers === true && turn.visible && !turn.background;
    try {
      submission = await chat.root.submit(
        {
          type: "input",
          content: input,
          requestId: turn.requestId,
          whenBusy: turn.rejectIfBusy ? "reject" : turn.steers ? "steer" : "followUp",
          ...(keptOnStop ? { onAbort: "keep" as const } : {}),
        },
        context,
      );
    } catch (error) {
      if (error instanceof ConversationBusy) {
        return { status: "busy", finalText: "", error: "Stella is already handling another turn." };
      }
      throw error;
    }
    if (placement) {
      placement.submission = submission;
      if (placement.canceled) await stopPlacement(placement);
    }
    const settled = await submission.wait(context);
    if (settled.status === "unanswered") {
      const handedOn = chat.mirror?.handedOn(turn.requestId);
      if (handedOn) {
        if (await handedOn) return { status: "ok", finalText: "" };
        return {
          status: "error",
          finalText: "",
          error: "Stella runs on another computer right now, and this message couldn't reach her there. Send it again in a moment.",
        };
      }
      if (settled.reason === "aborted") return { status: "error", finalText: "", error: "Stopped." };
      return { status: "error", finalText: "", error: unansweredText(settled) || "The turn did not finish." };
    }
    const answer = settled.type === "input" ? settled.answer : undefined;
    if (answer === undefined) return { status: "ok", finalText: "" };
    const page = await chat.root.entries({ minEntryId: answer, maxEntryId: answer }, 1, undefined, context);
    const message = (page.items[0] as unknown as PiEntry | undefined)?.model?.[0];
    if (turn.steers && settled.entry !== undefined && (await joinedLater(chat, settled.entry, answer))) return { status: "ok", finalText: "" };
    return { status: "ok", finalText: splitMessageReplyRefs(message).text.trim() };
  };

  const voiceTranscript = async (
    conversationId: string,
    said: {
      eventId?: string;
      role: "user" | "assistant";
      text: string;
      timestamp?: number;
      hidden?: boolean;
      voiceSession?: { durationMs: number };
    },
  ): Promise<void> => {
    // No longer here, and a line that comes late doesn't bring it back, unless its account still has it.
    if (await chatGone(conversationId)) {
      if (conversationId.startsWith("local_")) return;
      const inAccount = await askAccount(conversationId);
      if (inAccount === false) return;
      const journal = options.journal?.(conversationId);
      if (inAccount === undefined && journal && !journal.soleWriter) throw new Error("The account hasn't said yet whether it still has this chat.");
    }
    const chat = await open(conversationId);
    (await takeUpWork(conversationId, chat, "person"))();
    const timestamp = said.timestamp ?? Date.now();
    const marks = { source: "voice" as const, ...(said.voiceSession ? { voiceSession: said.voiceSession } : {}) };
    const message =
      said.role === "user"
        ? {
            role: "user" as const,
            content: [{ type: "text" as const, text: said.text, ...(said.hidden ? { stella: { hidden: true } } : {}) }],
            timestamp,
            ...marks,
          }
        : ({
            role: "assistant",
            content: [{ type: "text", text: said.text }],
            api: "stella-voice",
            provider: "stella",
            model: "realtime-voice",
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            stopReason: "stop",
            timestamp,
            ...marks,
            ...(said.hidden ? { stella: { hidden: true } } : {}),
          } as AssistantMessage);
    await pinChat(chat, () =>
      chat.root.submit(
        {
          type: "write",
          ...(said.eventId ? { requestId: `voice-said:${said.eventId}` } : {}),
          entry: { kind: said.role === "user" ? "pi.user" : "pi.assistant", model: [message as Message] },
        },
        context,
      ),
    );
  };

  const voiceHistoryItemOf = (entry: PiEntry): VoiceHistoryItem | undefined => {
    const message = entry.model?.[0];
    if (entry.kind === "pi.user" && message?.role === "user") {
      const text = piUserView(message).text || ((message as PiUserMessage).source === "voice" ? piMessageText(message) : "");
      if (text.trim() && !isPiAgentText(text)) {
        return { role: "user", content: text, timestamp: message.timestamp };
      }
    } else if (entry.kind === "pi.assistant" && message?.role === "assistant") {
      const text = splitMessageReplyRefs(message).text.trim();
      if (text.trim()) return { role: "assistant", content: text, timestamp: message.timestamp };
    }
    return undefined;
  };

  const isSafeguardClearEntry = (entry: EntryRecord): boolean => {
    const data = entry.data as (Partial<SafeguardEntryData> & { safeguardCleared?: unknown }) | undefined;
    return data?.safeguardCleared === true || (entry.kind === SAFEGUARD_ENTRY_KIND && data?.state === "cleared");
  };

  const omittedIdsOfEntry = (entry: EntryRecord): number[] => {
    const ids: number[] = [];
    if (entry.edits) {
      for (const edit of entry.edits) {
        if (edit.action === "omit") ids.push(edit.target);
      }
    }
    if (entry.kind === SAFEGUARD_ENTRY_KIND) {
      const data = entry.data as Partial<SafeguardEntryData> | undefined;
      if (data?.state === "removed" && Array.isArray(data.targets)) {
        for (const target of data.targets) {
          if (typeof target === "number") ids.push(target);
        }
      }
    }
    return ids;
  };

  const applyVoiceEntries = (
    window: Array<{ id: number; item?: VoiceHistoryItem }>,
    entries: readonly EntryRecord[],
  ): number => {
    let throughId = window.at(-1)?.id ?? 0;
    for (const entry of entries) {
      if (entry.id > throughId) throughId = entry.id;
      if (isSafeguardClearEntry(entry)) {
        window.length = 0;
        continue;
      }
      const omitted = omittedIdsOfEntry(entry);
      if (omitted.length > 0) {
        const drop = new Set(omitted);
        for (let i = window.length - 1; i >= 0; i -= 1) {
          if (drop.has(window[i]!.id)) window.splice(i, 1);
        }
      }
      const item = voiceHistoryItemOf(entry as unknown as PiEntry);
      window.push(item ? { id: entry.id, item } : { id: entry.id });
    }
    if (window.length > VOICE_HISTORY_ENTRIES) {
      window.splice(0, window.length - VOICE_HISTORY_ENTRIES);
    }
    return throughId;
  };

  const voiceHistory = async (conversationId: string): Promise<VoiceHistoryItem[]> => {
    const chat = await open(conversationId);
    return await pinChat(chat, async () => {
      const cached = chat.voiceHistoryCache;
      if (cached) {
        let cursor: Cursor | undefined;
        do {
          const page = await chat.root.entries(
            { minEntryId: (cached.throughId + 1) as EntryId, order: "ascending" },
            VOICE_HISTORY_ENTRIES,
            cursor,
            context,
          );
          if (page.items.length > 0) {
            cached.throughId = Math.max(cached.throughId, applyVoiceEntries(cached.window, page.items));
          }
          cursor = page.next;
        } while (cursor !== undefined);
        return cached.window.flatMap((slot) => (slot.item ? [slot.item] : []));
      }
      const page = await chat.root.entries({}, VOICE_HISTORY_ENTRIES, undefined, context);
      const ordered = [...page.items].reverse();
      const window: Array<{ id: number; item?: VoiceHistoryItem }> = [];
      const throughId = applyVoiceEntries(window, ordered);
      chat.voiceHistoryCache = { throughId, window };
      return window.flatMap((slot) => (slot.item ? [slot.item] : []));
    });
  };

  const startAgent = async (
    conversationId: string,
    agent: { key: string; threadId?: string; description: string; prompt: string; ownPlan?: true; topTier?: true; scheduled?: true; requestedModel?: string; workAccount?: string },
  ): Promise<{ threadId: string }> => {
    const { ownPlan, topTier, workAccount, ...start } = agent;
    if (topTier && !(await options.alwaysOn?.().catch(() => false))) throw new OwnPlanRefused("Always-on Stella is off.");
    const plan = topTier ? await topTierModel() : ownPlan ? await ownPlanModel() : undefined;
    if (plan && "refused" in plan) throw new OwnPlanRefused(plan.refused);
    const chat = await ready(conversationId);
    const placed = await takeUpWork(conversationId, chat, "stella", workAccount);
    try {
      const { threadId } = await chat.startAgent(
        { ...start, ...(plan ? { model: plan.model, thinkingLevel: plan.thinkingLevel } : {}) },
        context,
      );
      return { threadId };
    } finally {
      placed();
    }
  };

  const ownPlanProblem = async (): Promise<string | undefined> => {
    const plan = await ownPlanModel().catch((error: unknown) => ({ refused: error instanceof Error ? error.message : String(error) }));
    return "refused" in plan ? plan.refused : undefined;
  };

  const observeAgents = (conversationId: string, chat: Chat): void => {
    if (chat.agentsObserved) return;
    chat.agentsObserved = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const rootId = chat.root.id;
    const concernsAgents = (change: CommitPublication["changes"][number]): boolean => {
      if (change.type === "document") return change.conversationId !== rootId || change.record.kind === STELLA_AGENTS_DOC_KIND;
      if (change.type === "document.copy") return change.conversationId !== rootId;
      if (change.type === "entry") return change.value.conversationId !== rootId;
      if (change.type === "conversation") return change.value.id !== rootId;
      return change.type === "task";
    };
    try {
      chat.harness.observeCommits({
        advance: (publication) => {
          if (timer !== undefined || !publication.changes.some(concernsAgents)) return;
          timer = setTimeout(() => {
            timer = undefined;
            options.emit({ conversationId, events: [{ type: "agents_changed" }] });
          }, AGENTS_CHANGED_MS);
        },
        end: () => {
          clearTimeout(timer);
          timer = undefined;
          chat.agentsObserved = false;
        },
      });
    } catch (error) {
      chat.agentsObserved = false;
      options.report(error);
    }
  };

  const agents = async (conversationId: string): Promise<PiChatAgentsResult> => {
    if (!chats.has(conversationId) && !(await stat(path.join(directory, fileName(conversationId))).catch(() => undefined))) {
      return { agents: [] };
    }
    const chat = await open(conversationId);
    observeAgents(conversationId, chat);
    const records = await chat.agentRecords(context);
    const pausedBy = (threadId: string): LocalAgentPause | undefined =>
      usageLimitPaused(conversationId, threadId)
        ? "usage-limit"
        : chat.paused || claudeSignInHeld(conversationId, threadId)
          ? "sign-in"
          : undefined;
    return {
      agents: records.map(({ placement: _placement, stopped: _stopped, ...agent }) => {
        const paused = agent.status === "running" ? pausedBy(agent.threadId) : undefined;
        return paused ? { ...agent, paused } : agent;
      }),
    };
  };

  /** Tells the phone about a task of the account that was signed in when it was seen, and of nobody else. */
  const notifyActivity = async (request: Extract<PiChatRequest, { op: "activity" }>): Promise<{ ok: boolean }> => {
    const notes = options.workAccounts;
    const { conversationId, account, startedAt, kind, taskId, title } = request;
    if (!notes || !options.notifyActivity) return { ok: false };
    for (let waited = 0; notes.now() === null && waited < NOTICE_SIGN_IN_WAIT_MS; waited += 250) {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    const owner = notes.of(conversationId);
    if (notes.now() !== account || (owner !== undefined && owner !== account)) return { ok: false };
    if (conversationId.startsWith("local_") && startedAt < notes.since(conversationId)) return { ok: false };
    await options.notifyActivity(account, { kind, taskId, ...(title ? { title } : {}) });
    return { ok: true };
  };

  const messageAgent = async (
    conversationId: string,
    message: { key: string; threadId: string; message: string },
  ): Promise<void> => {
    const chat = await ready(conversationId);
    const placed = await takeUpWork(conversationId, chat, "person");
    try {
      await chat.messageAgent(message, context);
    } finally {
      placed();
    }
  };

  const runPlacedAgent = async (
    conversationId: string,
    run: Omit<Parameters<OpenStellaHarness["runPlacedAgent"]>[0], "runsOn"> & {
      model?: string;
    },
  ): ReturnType<OpenStellaHarness["runPlacedAgent"]> => {
    placedIn.set(run.agentKey, conversationId);
    const taken = await takeUpWork(conversationId, await open(conversationId), "person");
    const placedRunKey = `placed:${run.runKey}`;
    let end = () => {};
    const placed = { runKey: run.runKey, cancel: new AbortController(), ended: new Promise<void>((resolve) => (end = resolve)) };
    const superseded = placedRuns.get(run.agentKey);
    placedRuns.set(run.agentKey, placed);
    const { model, signal, ...placedRun } = run;
    const stop = () => placed.cancel.abort(signal?.reason);
    if (signal?.aborted) stop();
    else signal?.addEventListener("abort", stop, { once: true });
    try {
      if (superseded && superseded.runKey !== run.runKey) {
        superseded.cancel.abort(asksForSwitch(run.prompt) ? PLACED_AGENT_SWITCHED : PLACED_AGENT_JOINED);
        await superseded.ended;
      }
      let runsOn: RunsOn | undefined;
      const kept = model
        ? await (await open(conversationId)).keptModel({ agentKey: run.agentKey, ...(run.threadId ? { threadId: run.threadId } : {}), cloudModel: model, prompt: run.prompt, ...(run.earlierModel !== undefined ? { earlierModel: run.earlierModel } : {}) }, context)
        : undefined;
      if (kept) runsOn = kept;
      else if (model) {
        const choice = await agentModel(conversationId, model).catch((error: unknown) => error instanceof Error ? error : new Error(String(error)));
        const problem =
          choice instanceof Error
            ? choice.message
            : !("runsOn" in choice)
              ? `"${model}" runs on Claude Code, not on Stella's own agents.`
              : undefined;
        if (problem !== undefined || choice instanceof Error || !("runsOn" in choice)) {
          return {
            threadId: run.threadId ?? run.agentKey,
            status: "error",
            error: `This device couldn't run the agent on "${model}": ${problem}`,
          };
        }
        runsOn = choice.runsOn;
      }
      await modelsSettled(await open(conversationId), PLACED_MODELS_WAIT_MS);
      const chat = await ready(conversationId);
      const engineModel = runsOn?.model ?? (await chat.root.agent(context)).model;
      if (run.threadId) {
        runStarted(run.threadId, placedRunKey);
        await teardownSettled(run.threadId);
      }
      if (onClaudeCode(engineModel)) {
        const problem = await options.claudeCodeProblem?.().catch(() => undefined);
        if (problem) {
          return {
            threadId: run.threadId ?? run.agentKey,
            status: "error",
            error: `${problem} This agent was started from another device to run on Claude Code here; once Claude is signed in on this computer, message it to try again, or start it in the cloud.`,
          };
        }
      }
      if (engineModel?.provider === ANTIGRAVITY_CLI_PROVIDER_ID) {
        const problem = await options.antigravityCliProblem?.().catch(() => undefined);
        if (problem) {
          return {
            threadId: run.threadId ?? run.agentKey,
            status: "error",
            error: `${problem} This agent was started from another device to run on Google Antigravity here; once Antigravity is signed in on this computer, message it to try again.`,
          };
        }
      }
      const result = await chat.runPlacedAgent({ ...placedRun, ...(runsOn ? { runsOn } : {}), ...(model ? { cloudModel: model } : {}), signal: placed.cancel.signal }, context);
      if (result.status !== "moved") await noteAgentThread(result.threadId, conversationId).catch((error: unknown) => options.report(error));
      if (result.status !== "moved" && placed.cancel.signal.reason !== PLACED_AGENT_JOINED) {
        const record = (await chat.harness.snapshot(StellaAgentsDoc, chat.root.id, context).catch(() => undefined))?.agents[result.threadId];
        if (run.threadId) runEnded(run.threadId, placedRunKey);
        placedThreads.set(run.agentKey, result.threadId);
        if (result.status === "error" || (result.status === "ok" && result.waitingFor === undefined && record?.finished === true)) {
          await endTaskHere(conversationId, result.threadId, "ended");
        }
        options.agentRunEnded?.({
          conversationId,
          threadId: result.threadId,
          interrupted: result.status === "canceled",
          waiting: result.status === "ok" && result.waitingFor !== undefined,
          finished: result.status === "ok" && record?.finished === true,
          ...(result.status === "ok" && result.finalText ? { report: result.finalText } : {}),
        });
      }
      return result;
    } finally {
      if (run.threadId) runEnded(run.threadId, placedRunKey);
      signal?.removeEventListener("abort", stop);
      if (placedRuns.get(run.agentKey) === placed) placedRuns.delete(run.agentKey);
      taken();
      end();
    }
  };

  const agentHistory = async (conversationId: string, threadId: string | undefined, args: Record<string, unknown>): Promise<unknown> => {
    const chat = await ready(conversationId);
    const index = historyIndex.forStore(fileName(conversationId));
    return await chat.threadHistory(
      threadId,
      args,
      async (agentConversationId, query) => await conversationHistoryQuery(chat.harness, agentConversationId, query, context, index),
      context,
      threadId !== undefined && options.memoryEnabled?.() === false ? { agentsOnly: true } : {},
    );
  };

  const steerPlacedAgent = async (message: { key: string; agentKey: string; message: string }): Promise<boolean> => {
    const conversationId = placedIn.get(message.agentKey);
    if (!conversationId) return false;
    await teardownSettled(placedThreads.get(message.agentKey));
    return await (await open(conversationId)).steerPlacedAgent(message, context);
  };

  const tasksRunningHere = async (chat: Chat): Promise<ResumedTask[]> => {
    const state = await chat.harness.snapshot(StellaAgentsDoc, chat.root.id, context);
    const here = new Map(Object.entries(state?.agents ?? {}).filter(([, agent]) => !agent.remote));
    if (here.size === 0) return [];
    const running = (await chat.agentRecords(context)).filter((record) => here.has(record.threadId) && record.status === "running");
    return await Promise.all(
      running.map(async (record) => {
        const conversationId = here.get(record.threadId)?.conversationId;
        const role =
          conversationId !== undefined && conversationId >= 0
            ? await chat.harness.snapshot(StellaAgentDoc, conversationId as ConversationId, context).catch(() => undefined)
            : undefined;
        return {
          threadId: record.threadId,
          description: record.description,
          ...(role?.startedBy && role.depth > 1 ? { startedBy: role.startedBy } : {}),
        };
      }),
    );
  };

  const stopsLanding = new Map<string, Set<Promise<unknown>>>();

  const cancelPlacedAgent = async (agentKey: string, runKey: string, stopped?: boolean): Promise<boolean> => {
    const placed = placedRuns.get(agentKey);
    if (placed && placed.runKey !== runKey) return false;
    if (!stopped) {
      placed?.cancel.abort();
      return placed !== undefined;
    }
    placed?.cancel.abort(PLACED_AGENT_STOPPED);
    const candidates = new Set([...(placedIn.has(agentKey) ? [placedIn.get(agentKey)!] : []), ...chats.keys(), ...(await activeSet())]);
    for (const conversationId of candidates) {
      const chat = await open(conversationId).catch(() => undefined);
      if (!chat) continue;
      const state = await chat.harness.snapshot(StellaAgentsDoc, chat.root.id, context).catch(() => undefined);
      const threadId =
        state?.calls[`placed:${agentKey}`]?.threadId ??
        Object.entries(state?.agents ?? {}).find(([, agent]) => agent.placedAs === agentKey)?.[0];
      if (!threadId || state?.agents[threadId]?.remote) continue;
      const stop = chat.modelsReady
        .catch(() => undefined)
        .then(() => chat.stopAgent(threadId, context));
      const pending = stopsLanding.get(conversationId) ?? new Set<Promise<unknown>>();
      stopsLanding.set(conversationId, pending.add(stop));
      await stop.finally(() => pending.delete(stop));
      return true;
    }
    return true;
  };

  let resuming: Promise<unknown> = Promise.resolve();
  const resumeChats = async (left: boolean): Promise<ResumedChat[]> => {
    const resumed: ResumedChat[] = [];
    if (!left) await clearLeftNotes();
    // Read at every start, as a damaged one is put aside then. The schedules read it too and wait until they can.
    await ownerIndex();
    const ids = left ? [...leftForAccount] : [...(await activeSet())];
    const cloud = (id: string) => !id.startsWith("local_");
    // Only of chats with work under way, and all at once.
    await Promise.all(ids.filter((id) => !cloud(id)).map(localWorkOf));
    let waitedForAccount = false;
    for (const conversationId of [...ids.filter((id) => !cloud(id)), ...ids.filter(cloud)]) {
      if (cloud(conversationId) && !waitedForAccount) {
        waitedForAccount = true;
        for (let waited = 0; !options.account?.() && waited < ACCOUNT_WAIT_MS; waited += 500) {
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
      }
      // Back on the list only if it still waits. Any other chat counts as busy again as soon as something opens it.
      leftForAccount.delete(conversationId);
      if (cloud(conversationId)) {
        const known = (await ownerIndex())[conversationId];
        if (known?.owner === undefined && (await askAccount(conversationId)) === false) continue;
      }
      // Also one whose account isn't known: signed out, it would go on with the free trial.
      if ((await waitsForItsAccount(conversationId)) || (cloud(conversationId) && options.signedInAs?.() === null)) {
        leftForAccount.add(conversationId);
        continue;
      }
      if (await otherAccountsChat(conversationId).catch(() => false)) continue;
      const chat = await open(conversationId).catch((error: unknown) => {
        options.report(error);
        return undefined;
      });
      if (!chat) continue;
      const agents = await tasksRunningHere(chat).catch((error: unknown) => {
        options.report(error);
        return [];
      });
      if (agents.length > 0) resumed.push({ conversationId, agents });
    }
    return resumed;
  };

  const older = async (conversationId: string, beforeEntryId: number): Promise<PiChatOlderResult> =>
    history(await open(conversationId), beforeEntryId);

  return {
    submit,
    withdraw,
    automation,
    async lentGateway(): Promise<{ gatewayOrigin: string; fetch: (input: string, init?: RequestInit) => Promise<Response> }> {
      const { access, gatewayOrigin } = await ensureGateway();
      return { gatewayOrigin, fetch: (input, init) => access.fetch(input, init) };
    },
    resumeUsageLimit,
    startAgent,
    ownPlanProblem,
    agents,
    messageAgent,
    runPlacedAgent,
    steerPlacedAgent,
    agentHistory,
    cancelPlacedAgent,
    voiceTranscript,
    voiceHistory,
    async cancelPlacement(placementRunId: string): Promise<{ canceled: boolean }> {
      const placement = placements.get(placementRunId);
      if (!placement) return { canceled: false };
      placement.canceled = true;
      await stopPlacement(placement);
      return { canceled: true };
    },
    async deliverAgentMessage(
      threadId: string,
      text: string,
      messageId: string,
      sender?: AgentInputSender,
      model?: string,
      workAccount?: string,
    ): Promise<"steered" | "resumed" | "queued" | "not_found"> {
      const conversationId = await chatOfTask(threadId);
      if (!conversationId || !text.trim()) return "not_found";
      const chat = await ready(conversationId);
      const record = await chat.agentStanding(threadId, context);
      if (!record) return "not_found";
      if (messageId.startsWith("schedule-gone:") && record.status !== "waiting") return "not_found";
      const report = parseAgentReportId(messageId);
      const automatic = !report && (isAutomaticInputId(messageId) || sender === "other");
      const wake = automatic && isOwnWakeId(messageId);
      const placed = await takeUpWork(conversationId, chat, sender === "user" ? "person" : "stella", workAccount);
      try {
        await chat.messageAgent(
          {
            key: `device:${messageId.trim() || crypto.randomUUID()}`,
            threadId,
            message: text,
            fromOrchestrator: true,
            ...(report ? { report: true as const, reportFrom: report.threadId } : {}),
            ...(wake ? { wake: true as const } : automatic ? { note: true as const } : {}),
            ...(model ? { model } : {}),
          },
          context,
        );
      } finally {
        placed();
      }
      const action = agentInputAction(
        record.status === "running" ? "running" : record.stopped ? "stopped" : "ended",
        sender === "other" ? "other" : agentInputSender({ id: messageId, byStarter: true }),
      );
      return action === "steer" ? "steered" : action === "hold" ? "queued" : "resumed";
    },
    async recheckWaiting(threadId: string): Promise<"told" | "live" | "unknown" | "not_waiting"> {
      const conversationId = (await threadIndex())[threadId];
      if (!conversationId) return "not_waiting";
      const chat = await ready(conversationId);
      return await chat.recheckWaiting(threadId, context);
    },
    stopAgent: stopLocalAgent,
    async deliverReport(conversationId: string, report: DeliveredReport): Promise<void> {
      await noteEngineReport(conversationId, report);
      if (report.untilPlaced) {
        if ((await brainHost(conversationId)) !== null) throw reportElsewhere();
      } else if (await noteOnBrain(conversationId, report.requestId, report.text)) return;
      const chat = await ready(conversationId);
      await caughtUp(chat);
      const reportId = report.requestId.startsWith(AGENT_REPORT_REQUEST_PREFIX)
        ? report.requestId.slice(AGENT_REPORT_REQUEST_PREFIX.length)
        : undefined;
      const receipt = reportId && parseAgentReportId(reportId) ? agentReportReceipt(reportId) : undefined;
      if (receipt && (await transcriptHasPrompt(chat, receipt))) return;
      await followPickedModel(chat);
      const hidden: TextContent & { stella: PiPartMarks & { hidden: true } } = {
        type: "text",
        text: report.text,
        stella: {
          hidden: true,
          ...(receipt ? { clientMsgId: receipt } : {}),
          ...(report.agentReport ? { agentReport: report.agentReport } : {}),
        },
      };
      const content = await withClockStamp(chat.root, [hidden], undefined, true);
      if (!report.untilPlaced) {
        await chat.root.submit(
          { type: "input", content, whenBusy: "followUp", onAbort: "keep", requestId: report.requestId },
          context,
        );
        return;
      }
      for (let round = 0; round < REPORT_ADMIT_ROUNDS; round += 1) {
        const submission = await chat.root.submit(
          {
            type: "input",
            content,
            whenBusy: "followUp",
            onAbort: "keep",
            requestId: round === 0 ? report.requestId : `${report.requestId}:again:${round}`,
          },
          context,
        );
        const outcome = await untilPlaced(conversationId, chat, submission);
        if (outcome === "placed") return;
        if (outcome === "elsewhere") throw reportElsewhere();
        if (receipt && (await transcriptHasPrompt(chat, receipt))) return;
      }
      throw new Error(`Stella's chat withdrew ${report.requestId} ${REPORT_ADMIT_ROUNDS} times before taking it in.`);
    },
    async agentStatus(
      threadId: string,
    ): Promise<
      | {
          conversationId: string;
          status: "running" | "waiting" | "completed" | "error" | "canceled";
          /** It sent its finished report and has not been given work since. */
          finished?: true;
          attempt: number;
          lastText?: string;
          waitingFor?: string;
          error?: string;
        }
      | undefined
    > {
      const conversationId = (await threadIndex())[threadId];
      if (!conversationId) return undefined;
      const chat = await open(conversationId);
      const record = await chat.agentStanding(threadId, context);
      if (!record) return undefined;
      return {
        conversationId,
        status:
          record.agentStatus === "failed"
            ? "error"
            : record.agentStatus === "canceled"
              ? record.agentStatus
              : record.status,
        ...(record.finished && record.status === "completed" && record.agentStatus === "completed" ? { finished: true as const } : {}),
        attempt: record.attempt,
        ...(record.lastText ? { lastText: record.lastText } : {}),
        ...(record.waitingFor ? { waitingFor: record.waitingFor } : {}),
        ...(record.error ? { error: record.error } : {}),
      };
    },
    /** Not a chat that waits for its account: that may take days. `ofAccount`: only what a sign-out would pause. */
    busy(ofAccount = false): boolean {
      return [...activeNow].some((id) => !leftForAccount.has(id) && !(ofAccount && localWork.get(id) === "" && !options.workAccounts?.of(id)));
    },
    waitsForItsAccount,
    async updateActivity(): Promise<"answering" | "working" | "ready"> {
      let working = false;
      for (const pending of chats.values()) {
        const chat = await pending;
        const live = await chat.harness.snapshot(LiveDoc, chat.root.id, context);
        if (!live?.run) continue;
        if (live.generation && !live.generation.retry) return "answering";
        working = true;
      }
      return working || liveRuns.size > 0 || taskTeardowns.size > 0 ? "working" : "ready";
    },
    async replying(): Promise<boolean> {
      for (const pending of chats.values()) {
        const chat = await pending.catch(() => undefined);
        if (chat && (await chat.harness.snapshot(LiveDoc, chat.root.id, context).catch(() => undefined))?.run) return true;
      }
      return false;
    },
    /** A model answer is being generated now: narrower than `replying`, which also covers a turn's tool runs and waits. */
    async answering(): Promise<boolean> {
      for (const pending of chats.values()) {
        const chat = await pending.catch(() => undefined);
        const live = chat ? await chat.harness.snapshot(LiveDoc, chat.root.id, context).catch(() => undefined) : undefined;
        if (live?.run && live.generation && !live.generation.retry) return true;
      }
      return false;
    },
    /** What the removal this runtime started with didn't take away. */
    async forgottenChats(): Promise<{ left: string[]; unsent: Record<string, UnsentReason>; attached: Record<string, number> }> {
      const { left, unsent, attached } = await swept;
      return { left: [...left], unsent, attached };
    },
    /** `left`: only what an earlier call left for an account, now that one is signed in. */
    resumeActive(left = false): Promise<ResumedChat[]> {
      // One after the other: the start may still be waiting for the sign-in that asks again, and each chat is told once.
      const done = resuming.then(() => resumeChats(left));
      resuming = done.catch(() => undefined);
      return done;
    },
    async noteStellaUpdates(): Promise<boolean> {
      const updates = await stellaUpdates.news();
      const account = options.account?.() ?? null;
      if (updates.length === 0 || !account) return true;
      const notedFile = path.join(options.dataDir, "state", STELLA_UPDATES_NOTED_FILE);
      const readNoted = async () => {
        const saved = await readJsonFile(notedFile, plainRecord, () => undefined, options.report);
        return (id: string): Set<string> => {
          const list = saved && typeof saved === "object" ? (saved as Record<string, unknown>)[id] : undefined;
          return new Set(Array.isArray(list) ? list.filter((entry): entry is string => typeof entry === "string") : []);
        };
      };
      const notedNow = await readNoted();
      const newlyNoted: Array<[string, string]> = [];
      let complete = true;
      const owned = Object.entries(await ownerIndex())
        .filter(([conversationId, owner]) => owner.owner === account && !conversationId.startsWith("local_"))
        .map(([conversationId]) => conversationId);
      for (const conversationId of owned) {
        const unnoted = updates.filter((update) => !notedNow(update.id).has(conversationId));
        if (unnoted.length === 0) continue;
        const touched = await stat(path.join(directory, `${conversationId}.sqlite`)).then((info) => info.mtimeMs, () => 0);
        if (Date.now() - touched > STELLA_UPDATE_NEWS_MS) continue;
        if (!(await brainHost(conversationId))) continue;
        const journal = options.journal?.(conversationId);
        if (!journal?.appendNote) continue;
        const chat = await open(conversationId);
        await caughtUp(chat);
        const { told, due } = await stellaUpdates.elsewhere(chat.root, unnoted, context);
        for (const update of told) newlyNoted.push([update.id, conversationId]);
        for (const update of due) {
          const text = await stellaUpdates.noteText(update);
          const payloadJson = JSON.stringify({ role: "user", content: [{ type: "text", text }], timestamp: update.at });
          try {
            await journal.appendNote({
              appendId: `stella-updated-${update.id}-${createHash("sha256").update(payloadJson).digest("hex").slice(0, 12)}`,
              payloadJson,
            });
            newlyNoted.push([update.id, conversationId]);
          } catch (error) {
            complete = false;
            options.report(error);
          }
        }
      }
      if (newlyNoted.length > 0) {
        const write = notedWriting.then(async () => {
          const noted = await readNoted();
          const ledger = Object.fromEntries(updates.map((update) => [update.id, noted(update.id)]));
          for (const [id, conversationId] of newlyNoted) ledger[id]?.add(conversationId);
          await mkdir(path.dirname(notedFile), { recursive: true });
          const temp = `${notedFile}.${process.pid}-${randomUUID()}.tmp`;
          await writeFile(temp, JSON.stringify(Object.fromEntries(Object.entries(ledger).map(([id, ids]) => [id, [...ids]]))));
          await rename(temp, notedFile);
        });
        notedWriting = write.catch(() => undefined);
        await write;
      }
      return complete;
    },    async noteRestart(resumed: readonly ResumedChat[], computer: { name: string; deviceId?: string }, at: number): Promise<void> {
      for (const { conversationId, agents } of resumed) {
        try {
          const chat = await open(conversationId);
          await chat.modelsReady.catch(() => undefined);
          await Promise.allSettled([...(stopsLanding.get(conversationId) ?? [])]);
          const records = new Map((await chat.agentRecords(context)).map((record) => [record.threadId, record]));
          const doc = await chat.harness.snapshot(StellaAgentsDoc, chat.root.id, context);
          const now = (threadId: string) => {
            const record = records.get(threadId);
            if (!record || record.status === "running") return record;
            const agent = doc?.agents[threadId];
            if (agent?.stopped || agent?.paused) return { status: "completed", stopped: true as const };
            if (record.status === "completed" && !record.stopped) return record;
            return { status: "error", error: record.error ?? "It ended without finishing after the restart." };
          };
          const forStella = agents.filter((agent) => !agent.startedBy);
          const byLead = new Map<string, ResumedTask[]>();
          for (const agent of agents) {
            if (agent.startedBy) byLead.set(agent.startedBy.threadId, [...(byLead.get(agent.startedBy.threadId) ?? []), agent]);
          }
          for (const [lead, helpers] of byLead) {
            const told =
              options.agentThreads && !conversationId.startsWith("local_")
                ? await options.agentThreads
                    .note({
                      noteId: `restart-${at}-${createHash("sha256").update(`${conversationId}\0${computer.deviceId ?? computer.name}\0${lead}`).digest("hex").slice(0, 16)}`,
                      conversationId,
                      fromThreadId: helpers[0]!.threadId,
                      toThreadId: lead,
                      text: restartNoteText(computer, at, helpers.map((agent) => ({ ...agent, now: now(agent.threadId) })), { helpers: true }),
                    })
                    .then(() => true)
                    .catch((error: unknown) => {
                      options.report(error);
                      return false;
                    })
                : false;
            if (!told) forStella.push(...helpers);
          }
          if (forStella.length === 0) continue;
          const text = restartNoteText(computer, at, forStella.map((agent) => ({ ...agent, now: now(agent.threadId) })));
          const appendId = `restart-${at}-${createHash("sha256").update(`${conversationId}\0${computer.deviceId ?? computer.name}`).digest("hex").slice(0, 12)}`;
          await appendHiddenNote(chat, conversationId, appendId, text, at);
        } catch (error) {
          options.report(error);
        }
      }
    },
    async request(request: PiChatRequest): Promise<unknown> {
      switch (request.op) {
        case "submit":
          return submit(request.conversationId, request.requestId, request.text, { tellUnplaced: true });
        case "abort": {
          for (const waiting of waitingSends.get(request.conversationId) ?? []) waiting.abort(new Error("Stopped."));
          // Nothing runs in it now, and its work can't be stopped before it goes on: a "stopped" reply would be untrue.
          if (await waitsForItsAccount(request.conversationId)) return { ok: false };
          const chat = await open(request.conversationId);
          await modelsSettled(chat);
          if (request.localTurnId !== undefined) {
            const stopped = await stopTurn(chat.harness, chat.root, request.localTurnId, context, interruptRootTurns(request.conversationId));
            if (stopped && (await brainHost(request.conversationId)) === null) await answerKept(request.conversationId, chat, true);
            return { ok: stopped };
          }
          for (const engine of cliEngines) engine.abort(request.conversationId);
          await stopStella(chat.harness, chat.root, context);
          if ((await brainHost(request.conversationId)) === null) await answerKept(request.conversationId, chat);
          return { ok: true };
        }
        case "watch":
          return watch(request.conversationId);
        case "unwatch":
          await unwatch(request.conversationId);
          return { ok: true };
        case "older":
          return older(request.conversationId, request.beforeEntryId);
        case "agents":
          return agents(request.conversationId);
        case "follow":
          await follow(request.conversationId);
          return { ok: true };
        case "sendMoved":
          options.emit({
            conversationId: request.conversationId,
            events: [{ type: "send_moved", requestId: request.requestId, userMessageId: request.userMessageId }],
          });
          return { ok: true };
        case "resumeUsageLimit":
          return await resumeUsageLimit(request.conversationId, request.choice);
        case "safeguard":
          return await resolveSafeguard(request.conversationId, request.action);
        case "journaled": {
          const chat = await open(request.conversationId);
          const settled = await caughtUp(chat);
          const relay = chat.mirror?.relayState(request.requestId);
          if (relay !== undefined) return { journaled: false, settled: relay === "failed" };
          const journaled = await transcriptHasPrompt(chat, request.requestId);
          return { journaled, settled: journaled || settled };
        }
        case "sendResult": {
          const chat = await chats.get(request.conversationId);
          if (!chat) return;
          const record = await submissionOf(chat, request.requestId);
          if (record) await tellSendResult(request.conversationId, chat, record);
          return { ok: true };
        }
        case "sendStatus":
          return await sendStatus(request.conversationId, request.requestId);
        case "sendFence":
          return await sendFence(request.conversationId, request.requestId);
        case "sendFailed":
          await recordNotTaken(request.conversationId, request.requestId, request.message).catch((error: unknown) =>
            options.report(error),
          );
          options.emit({
            conversationId: request.conversationId,
            events: [{ type: "send_failed", requestId: request.requestId, message: request.message }],
          });
          return { ok: true };
        case "files":
          return linkedFiles(request.conversationId);
        case "journal": {
          const opened = await chats.get(request.conversationId)?.catch(() => undefined);
          opened?.journalAdvanced?.();
          return { ok: true };
        }
        case "brain":
          if (request.fresh) expireBrain(request.conversationId);
          return brainPlacement(request.conversationId);
        case "move":
          return moveBrain(request.conversationId, request.target);
        case "importLocal":
          return importLocal(request.conversationId, request.fromConversationId);
        case "activity":
          return await notifyActivity(request);
        case "welcome":
          return welcome(request.conversationId, request.guide);
      }
    },
    copiedChats,
    async terminateCommands(): Promise<void> {
      await environments.terminateCommands(context);
    },
    /**
     * Removes every trace of the agent threads whose ids start with `threadPrefix` from this computer's chats and the
     * copies kept of them (`erase-rows.ts`). Refuses, changing nothing more, while Stella is working in a chat that holds one.
     */
    async eraseAgentThreads(threadPrefix: string): Promise<{ chats: number; threads: string[] }> {
      if (!threadPrefix) throw new Error("A thread prefix is required.");
      const isTarget = (threadId: string) => threadId.startsWith(threadPrefix) && threadId.length > threadPrefix.length;
      await swept;
      const names = (await readdir(directory).catch(() => [] as string[])).filter((name) => name.endsWith(".sqlite"));
      const threads = new Set<string>();
      const holding: Array<{ conversationId: string; job: EraseProcess; helpers: number[] }> = [];
      const working = () => new Error("Stella is still working in a chat that holds memory merge notes. Try again when she's done.");
      try {
        for (const name of names) {
          const job = startErase(options.eraseCommand(), { file: path.join(directory, name), scope: { threadPrefix }, copy: false });
          const found = await job.look().catch((error: unknown) => options.report(error));
          if (!found || found.rows === 0) {
            job.stop();
            continue;
          }
          for (const threadId of found.threads) threads.add(threadId);
          holding.push({ conversationId: name.replace(/\.sqlite$/u, ""), job, helpers: found.helpers });
        }
        for (const { conversationId } of holding) if (!(await isResting(conversationId))) throw working();
        for (const { conversationId, job, helpers } of holding) {
          const chat = await open(conversationId);
          await forgetEngineSessions(conversationId, chat.harness, chat.root.id);
          if (!(await eraseFromChat(conversationId, job, helpers))) throw working();
        }
      } finally {
        for (const { job } of holding) job.stop();
      }
      // Snapshots and set-aside copies of these stores (format-guard.ts) may hold the same threads.
      for (const name of names) {
        for (const { file } of await storeCopies(path.join(directory, name))) {
          const job = startErase(options.eraseCommand(), { file, scope: { threadPrefix }, copy: true });
          try {
            for (const threadId of (await job.look()).threads) threads.add(threadId);
            await job.round();
          } catch (error) {
            options.report(error);
          } finally {
            job.stop();
          }
        }
      }
      const index = await threadIndex();
      const known = Object.keys(index).filter(isTarget);
      for (const threadId of known) {
        threads.add(threadId);
        delete index[threadId];
      }
      if (known.length > 0) {
        const text = JSON.stringify(index);
        saving = saving.then(async () => {
          await writeFile(`${threadsFile}.tmp`, text);
          await rename(`${threadsFile}.tmp`, threadsFile);
        }).catch((error: unknown) => options.report(error));
        await saving;
      }
      const workDirs = path.join(options.dataDir, "agents");
      for (const day of await readdir(workDirs).catch(() => [] as string[])) {
        for (const name of await readdir(path.join(workDirs, day)).catch(() => [] as string[])) {
          if (isTarget(name)) await rm(path.join(workDirs, day, name), { recursive: true, force: true });
        }
      }
      options.cleanedAfterErase?.();
      return { chats: holding.length, threads: [...threads].sort() };
    },
    async close(): Promise<void> {
      closed = true;
      const ids = [...chats.keys()];
      const opened = await Promise.all([...chats.values()].map((chat) => chat.catch(() => undefined)));
      chats.clear();
      const sealed = opened.map((chat) => chat?.harness.close(context).catch(() => undefined));
      for (const conversationId of ids) for (const engine of cliEngines) engine.close(conversationId);
      for (const chat of opened) {
        if (!chat) continue;
        clearInterval(chat.idleCheck);
        clearInterval(chat.followCheck);
        chat.agentLog?.stop();
        await chat.mirror?.stop().catch(() => undefined);
        await chat.safeguardStream.stop().catch(() => undefined);
        await chat.localLog?.stop().catch(() => undefined);
        await chat.stream?.stop().catch(() => undefined);
      }
      await Promise.all(sealed);
      await saving;
      // A sign-out ends this process, and the next one has to find whose work it was.
      for (let tries = 1; unsavedWork.size > 0 && tries <= 10; tries += 1) {
        await new Promise((resolve) => setTimeout(resolve, 300));
        await Promise.all([...unsavedWork].map((conversationId) => saveLocalWork(conversationId, tries)));
      }
      if (retiringChats.size > 0) {
        await Promise.allSettled([...retiringChats.values()]);
      }
      await environments.cleanup(context);
    },
  };
}

export type DesktopChats = ReturnType<typeof desktopChats>;
