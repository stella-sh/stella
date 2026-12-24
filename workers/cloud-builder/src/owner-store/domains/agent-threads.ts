import { isCloudClaudeAccountKey, parseCloudModelSwitch, type CloudModelSwitch } from "@stella/contracts/cloud-native-state";
import { Effect } from "effect";
import { CARD_COLUMNS, type ThreadCard } from "../thread-card.js";
import { listPage, directoryCards, getCard, listLinks } from "../dormant-list.js";
import { registerIncrementalView, type FlushDelta } from "../store.js";
import {
  CLAUDE_USAGE_LIMIT_RESUME_PROMPT,
  usageLimitResumePrompt,
  claudeUsageLimitOf,
  claudeModelLimitOffer,
  type ClaudeUsageLimit,
  type ClaudeUsageLimitCard,
} from "@stella/contracts/claude-usage-limit";
import {
  AGENT_STOPPED_ERROR_CODE,
  AGENT_STOP_WIRE_REASON,
  AGENT_STOPPED_REASON,
  LIVE_STORED_AGENT_STATUSES,
  agentAttemptOutcomeOf,
  agentStatusSqlList,
  agentStatusOf,
  isAgentStopReason,
  isLiveAgentStatus,
} from "@stella/contracts/agent-status";
import {
  agentInputAction,
  sentByStarter as isStarterInput,
  agentInputSender,
  agentStanding,
  recordedAgentFacts,
  type AgentInputSender,
} from "@stella/contracts/agent-rules";
import {
  agentThreadTerminalStatus,
  readAgentStopResult,
  newAgentThreadId,
  type AgentControlCommand,
  type AgentControlExecutor,
  type AgentControlOutcome,
  type AgentControlResult,
  type AgentMoveReason,
  AGENT_MOVE_REASON_TEXT,
  type AgentThreadCalls,
  type AgentThreadViews,
  type AgentThreadControl,
  type AgentThreadLink,
  type AgentThreadSummary,
  type ComputerThreadRecord,
  INTERRUPTED_AGENT_REASON,
} from "@stella/contracts/backend/agent-threads";
import {
  AGENT_MESSAGE_MAX_CHARS,
  STELLA_MESSAGE_TARGET,
  formatAgentMessage,
  isFramedAgentMessage,
  normalizeAgentDirectoryStatus,
  type AgentDirectoryAgentRow,
  type AgentDirectorySessionRow,
  type AgentMessageSender,
} from "@stella/contracts/agent-directory";
import { DEVICE_OFFLINE_REASON, deviceOfflineText } from "@stella/contracts/device-offline";
import { longToolCall, type CurrentToolCall } from "@stella/contracts/long-tool-call";
import { deviceEngineSignIns, deviceModelRefusal } from "@stella/contracts/execution-context";
import {
  DEVICE_PRESENCE_RECONNECT_GRACE_MS,
  DEVICE_PRESENCE_RESTART_GRACE_MS,
  findDeviceDestination,
  SELECTED_DEVICE_NEEDS_CONSENT,
  type AgentStopDeviceReceipt,
  type DeviceDestination,
} from "@stella/contracts/turn-plane/placement";
import {
  agentMessageDelivery,
  AGENT_PROMPT_MAX_CHARS,
  AGENT_MOVE_FENCED,
  AGENT_REQUEST_ID_MISMATCH,
  AGENT_REQUEST_ID_USED,
  RUNNING_AGENT_THREADS_LIMIT,
  CONVERSATION_AGENT_THREADS_MAX,
  type AgentTaskMessageResult,
  type AgentMoveSettlement,
  type AgentTaskWakersResult,
} from "@stella/contracts/backend/agent-threads";
import { completedResultJson, resultReportedDone, DONE_ACCEPTED_TEXT, doneNotToStarterText, doneWhileHelpersWorkText, finishedAgainResultJson, helperWait } from "@stella/contracts/agent-messaging";
import { CONVERSATION_TITLE_MAX } from "@stella/contracts/backend/conversations";
import { readMainConversationId } from "./conversations.js";
import { cloudClaudeFullUntil, noteCloudClaudeLimit, selectCloudModel } from "./engines.js";
import { SAFEGUARD_CONTINUE_PROMPT } from "@stella/contracts/safeguard-block";
import {
  AGENT_REPORT_MAX_CHARS,
  AGENT_REPORT_NOTE_MAX_CHARS,
  agentReportId,
  agentReportReceipt,
  isPlaceholderAgentResult,
} from "@stella/contracts/backend/agent-reports";
import { isPlacementThreadId, placementRemoteThreadAgentId } from "@stella/contracts/placement-thread-id";
import { OWNER_GENERATION_STALE } from "@stella/contracts/backend/protocol";
import type { AgentLineage } from "@stella/contracts/agent-depth";
import type { CloudAgentAttemptState } from "../../cloud-agent-dispatch.js";
import type { CloudExecutionSelection } from "@stella/contracts/agent-engine";
import type { CloudAgentLifecycleCard } from "@stella/contracts/cloud-agent-lifecycle";
import type {
  ThreadCompletedEvent,
  ThreadIdleEvent,
  ThreadSpawnedEvent,
  TurnEventEvent,
  TurnStartedEvent,
} from "@stella/contracts/turn-plane/owner-events";
import {
  AGENT_WORKSPACE_SIZES,
  isAgentWorkspaceSize,
  TURN_ATTACHMENTS_MAX,
  type AgentWorkspaceSize,
} from "@stella/contracts/turn-plane/turn-start";
import { parseCloudExecutionSelection } from "../../turn-start-request.js";
import { normalizeDrivePath } from "./drive.js";
import { type AgentChangeApplied, agentChangeHooks, appendAgentEvent, endedKind, recordAgentChange, startedKind } from "./agent-events.js";
import { coldReceipts } from '../event-archive.js';
import { agentInvariants } from "./agent-invariants.js";
import { DEVICE_WAIT_JOB, deviceWaitDelay, deviceWaitJobId, deviceWaitScheduled, moveDeviceWait, waitForDevice } from "../device-wait.js";
import { boundReportText, checkWaitingReports, deriveAgentReport, endedWaiting, fileEarlierAttemptReport, fileLateOutcome, HELD_WHILE_STOPPED, liveDescendants, peerCanWakeRow, queueAgentNote, queueStellaNote, reportCommandSettled, resumeWaitingReports, resultTextOf, waitOf, waitOnStarter } from "./agent-reports.js";
import {
  WAITING_FOR_MAX_CHARS,
  helperStoppedText,
  helperWaker,
  scheduleWaker,
  teammateWaker,
  resultWaitingFor,
  resultWakers,
  WAKER_MAX_CHARS,
  WAKERS_MAX,
} from "@stella/contracts/agent-waiting";
import { resolveCurrentDeviceId } from "./devices.js";
import { setAgentLogHolder } from "./agent-logs.js";
import { defaultAgentExecution, resolveCloudSpawnExecution } from "../../cloud-spawn-model.js";
import { moveEnds, relocatedAgentBrief } from "@stella/agent/stella/relocated-brief";
import { AGENT_LOG_CLOUD_HOLDER, agentLogDeviceHolder } from "@stella/contracts/backend/agent-logs";
import { array, boolean, literal, number, object, optional, string, type Parser } from "../args.js";
import { RpcError } from "../errors.js";
import { log } from "../../build-session/shared/keys.js";
import { executionUnavailableMessage, snapshotAllowsExecution } from "../../owner-gate/support.js";
import { isUncappedAccount } from "@stella/contracts/uncapped-accounts";
import { enforceOwnerRateLimit } from "../rate-limit.js";
import {
  DispatchError,
  type OwnerContext,
  type OwnerDb,
  type OwnerDbReader,
  type OwnerDomain,
  type OwnerJobs,
  type OwnerViewContext,
} from "../registry.js";
import { isSlackConversationId, NOT_SLACK_CONVERSATION_SQL } from "../../slack/conversation-id.js";
import {
  ackNotedStarter,
  ackStarter,
  attemptCredit,
  attemptStartCredit,
  forgetStarterInput,
  freezeTurnCut,
  markStarterConsumed,
  noteCarriedStarterDebt,
  noteStarterAdmitted,
  noteStarterInput,
  owesStarter,
  STARTER_CUT_MIGRATION,
  STARTER_DEBT_MIGRATION,
  starterAnsweredIn,
  turnCredit,
} from "./starter-debt.js";

export type ThreadRow = {
  thread_id: string;
  conversation_id: string;
  owner_generation: string | null;
  idle_json?: string | null;
  parent_turn_id: string | null;
  parent_thread_id: string | null;
  executor_device_id: string | null;
  requested_model: string | null;
  harness: string | null;
  origin_device_id: string | null;
  origin_conversation_id: string | null;
  origin_delivery_ack_at: number | null;
  description: string;
  placement: string;
  agent_type: string;
  execution_json: string | null;
  attempt_generation: number;
  status: string;
  result_json: string | null;
  error_message: string | null;
  hold_reason: HoldReason | null;
  hold_until: number | null;
  workspace: string | null;
  scheduled?: number | null;
  created_at: number;
  updated_at: number;
};

type HoldReason = "usage_limit" | "usage_limit_monthly";

type TurnRow = {
  turn_id: string;
  thread_id: string | null;
  conversation_id: string | null;
  owner_generation: string | null;
  attempt_generation: number | null;
  status: string;
  client_msg_id: string | null;
  spawn_fingerprint: string | null;
  dispatch_id: string | null;
  created_at: number;
  updated_at: number;
};

export const AGENT_THREADS_MIGRATION = {
  id: "agent-threads.1-init",
  statements: [
    `CREATE TABLE agent_threads (
       thread_id TEXT PRIMARY KEY,
       conversation_id TEXT NOT NULL,
       owner_generation TEXT,
       parent_turn_id TEXT,
       parent_thread_id TEXT,
       workspace_fork_id TEXT,
       origin_device_id TEXT,
       origin_conversation_id TEXT,
       origin_delivery_ack_at INTEGER,
       description TEXT NOT NULL,
       placement TEXT NOT NULL,
       agent_type TEXT NOT NULL,
       execution_json TEXT,
       attempt_generation INTEGER NOT NULL DEFAULT 0,
       status TEXT NOT NULL,
       result_json TEXT,
       error_message TEXT,
       created_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL
     )`,
    "CREATE INDEX agent_threads_conversation ON agent_threads (conversation_id, updated_at DESC)",
    "CREATE INDEX agent_threads_updated ON agent_threads (updated_at DESC)",
    `CREATE INDEX agent_threads_device ON agent_threads (origin_device_id, owner_generation, updated_at DESC)
       WHERE origin_delivery_ack_at IS NULL`,
    `CREATE TABLE agent_turns (
       turn_id TEXT PRIMARY KEY,
       thread_id TEXT,
       conversation_id TEXT,
       owner_generation TEXT,
       attempt_generation INTEGER,
       status TEXT NOT NULL,
       client_msg_id TEXT,
       spawn_fingerprint TEXT,
       created_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL
     )`,
    "CREATE UNIQUE INDEX agent_turns_client_msg ON agent_turns (client_msg_id) WHERE client_msg_id IS NOT NULL",
    "CREATE INDEX agent_turns_thread ON agent_turns (thread_id, created_at DESC)",
    `CREATE TABLE agent_turn_files (
       turn_id TEXT NOT NULL,
       path TEXT NOT NULL,
       entry_json TEXT NOT NULL,
       updated_at INTEGER NOT NULL,
       PRIMARY KEY (turn_id, path)
     )`,
    `CREATE TABLE agent_cancel_receipts (
       cancel_request_id TEXT PRIMARY KEY,
       thread_id TEXT NOT NULL,
       result_json TEXT NOT NULL,
       created_at INTEGER NOT NULL
     )`,
  ],
};

const CLIENT_MSG_ID_PATTERN = /^[A-Za-z0-9._:-]{8,64}$/;
const CONTROL_REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;
const OUTPUT_FILE_CARD_MAX = 20;
const DISPATCH_MAX_ATTEMPTS = 3;
const DISPATCH_RETRY_MS = 15_000;
const DEVICE_AVAILABILITY_WAIT_MS = 7 * 24 * 60 * 60_000;
const DISPATCH_JOB = "agentThreads.dispatch";
const DEVICE_AVAILABILITY_CODES = new Set<string>([
  "SELECTED_DEVICE_OFFLINE",
  "SELECTED_DEVICE_UNAVAILABLE",
  SELECTED_DEVICE_NEEDS_CONSENT,
]);
const COMMAND_JOB = "agentThreads.deviceMessage";
const COMMAND_RETRY_MS = 10_000;
const commandJobId = (commandId: string): string => `devmsg:${commandId}`;
const COMMAND_WAIT_MS: Record<AgentControlCommand["kind"], number> = {
  message: DEVICE_AVAILABILITY_WAIT_MS,
  resume: DEVICE_AVAILABILITY_WAIT_MS,
  stop: DEVICE_AVAILABILITY_WAIT_MS,
};
const COMMAND_TTL_MS = 8 * 24 * 60 * 60_000;
const REPORT_OUTBOX_SOURCE = "owner:report-outbox";
/** The outcome of a dropped command whose report no longer held. */
export const SUPERSEDED_REPORT = "superseded";
const OVERDUE_REPORT_RETRY_MS = 60 * 60_000;
const TERMINAL_STATUSES = new Set(["completed", "failed", "canceled"]);
type TerminalStatus = "completed" | "failed" | "canceled";

const endedError = (
  reported: { status: string; errorMessage?: string | null; errorCode?: string | null },
): string | null =>
  reported.status === "paused" || reported.errorCode === AGENT_STOPPED_ERROR_CODE || isAgentStopReason(reported.errorMessage)
    ? AGENT_STOPPED_REASON
    : (reported.errorMessage ?? null);
const ACTIVE_STATUSES = new Set(["running"]);

export const AGENT_THREADS_DEVICE_EXECUTOR_MIGRATION = {
  id: "agent-threads.4-device-executor",
  statements: [
    "ALTER TABLE agent_threads ADD COLUMN executor_device_id TEXT",
    "ALTER TABLE agent_turns ADD COLUMN dispatch_id TEXT",
    "CREATE INDEX agent_turns_dispatch ON agent_turns (dispatch_id) WHERE dispatch_id IS NOT NULL",
  ],
};

export const AGENT_THREADS_REQUESTED_MODEL_MIGRATION = {
  id: "agent-threads.5-requested-model",
  statements: ["ALTER TABLE agent_threads ADD COLUMN requested_model TEXT"],
};

export const AGENT_THREADS_SCHEDULED_MIGRATION = {
  id: "agent-threads.28-scheduled",
  statements: ["ALTER TABLE agent_threads ADD COLUMN scheduled INTEGER"],
};

/** Superseded by the ordered starter ledger (starter-debt.ts); the column stays unused. */
export const AGENT_THREADS_OWES_STARTER_MIGRATION = {
  id: "agent-threads.29-owes-starter",
  statements: ["ALTER TABLE agent_threads ADD COLUMN owes_starter INTEGER"],
};

const markScheduled = (db: OwnerContext["db"], threadId: string, scheduled: boolean | undefined): void => {
  if (scheduled === true) db.run("UPDATE agent_threads SET scheduled = 1 WHERE thread_id = ? AND scheduled IS NULL", threadId);
};

export const AGENT_THREADS_HARNESS_MIGRATION = {
  id: "agent-threads.9-harness",
  statements: ["ALTER TABLE agent_threads ADD COLUMN harness TEXT"],
};

export const AGENT_COMMANDS_MIGRATION = {
  id: "agent-threads.10-command-outbox",
  statements: [
    `CREATE TABLE agent_commands (
       command_id TEXT PRIMARY KEY,
       thread_id TEXT NOT NULL,
       kind TEXT NOT NULL,
       executor TEXT NOT NULL,
       device_id TEXT,
       owner_generation TEXT NOT NULL,
       text TEXT NOT NULL,
       next_json TEXT,
       source TEXT NOT NULL,
       state TEXT NOT NULL,
       outcome TEXT,
       result_json TEXT,
       attempts INTEGER NOT NULL DEFAULT 0,
       created_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL,
       delivered_at INTEGER
     )`,
    "CREATE INDEX agent_commands_pending ON agent_commands (created_at) WHERE state = 'pending'",
    "CREATE INDEX agent_commands_thread ON agent_commands (thread_id, kind) WHERE state = 'pending'",
    "CREATE INDEX agent_commands_created ON agent_commands (created_at)",
    `INSERT INTO agent_commands
       (command_id, thread_id, kind, executor, device_id, owner_generation, text, source,
        state, attempts, created_at, updated_at)
     SELECT message_id, thread_id, kind, 'local', device_id, owner_generation, text, 'migration',
            'pending', attempts, created_at, created_at
       FROM agent_device_messages WHERE delivered_at IS NULL`,
  ],
};

export const AGENT_THREADS_DROP_WORKSPACE_FORK_MIGRATION = {
  id: "agent-threads.3-drop-workspace-fork",
  statements: ["ALTER TABLE agent_threads DROP COLUMN workspace_fork_id"],
};

const summary = (row: ThreadCard, ownerId: string): AgentThreadSummary => ({
  ownerId,
  threadId: row.thread_id,
  conversationId: row.conversation_id,
  ...(row.parent_turn_id !== null ? { parentTurnId: row.parent_turn_id } : {}),
  ...(row.parent_thread_id !== null ? { parentThreadId: row.parent_thread_id } : {}),
  ...(row.executor_device_id !== null ? { executorDeviceId: row.executor_device_id } : {}),
  description: row.description,
  placement: row.placement === "computer" ? "computer" : "cloud",
  agentType: row.agent_type,
  status: row.status,
  attemptGeneration: row.attempt_generation,
  ...(row.result_json !== null ? { resultJson: row.result_json } : {}),
  ...(row.error_message !== null ? { errorMessage: row.error_message } : {}),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const control = (row: ThreadRow): AgentThreadControl => ({
  threadId: row.thread_id,
  conversationId: row.conversation_id,
  attemptGeneration: row.attempt_generation,
  threadUpdatedAt: row.updated_at,
  status: row.status,
});

const readThread = (db: OwnerDbReader, threadId: string): ThreadRow | null =>
  db.one<ThreadRow>("SELECT * FROM agent_threads WHERE thread_id = ?", threadId);

const threadLineage = (db: OwnerDbReader, thread: ThreadRow): AgentLineage => {
  if (!thread.parent_thread_id) return { depth: 1 };
  const parent = readThread(db, thread.parent_thread_id);
  let depth = 2;
  const seen = new Set([thread.thread_id, thread.parent_thread_id]);
  for (let id = parent?.parent_thread_id ?? null; id && !seen.has(id); id = readThread(db, id)?.parent_thread_id ?? null) {
    seen.add(id);
    depth += 1;
  }
  return { depth, startedBy: { threadId: thread.parent_thread_id, label: parent?.description || "An agent" } };
};

const PLACEMENT_ALIAS_SCAN_MAX = 500;

const placementAliasThreadId = (
  db: OwnerDbReader,
  alias: string,
  conversationId?: string,
): string | null => {
  const queries = conversationId
    ? (["conversation_id", "origin_conversation_id"] as const).map((column) =>
        db.all<{ thread_id: string }>(
          `SELECT thread_id FROM agent_threads WHERE ${column} = ? AND executor_device_id IS NOT NULL`,
          conversationId,
        ),
      )
    : [
        db.all<{ thread_id: string }>(
          `SELECT thread_id FROM agent_threads WHERE executor_device_id IS NOT NULL
            ORDER BY updated_at DESC LIMIT ?`,
          PLACEMENT_ALIAS_SCAN_MAX,
        ),
      ];
  for (const rows of queries) {
    const match = rows.find((row) => placementRemoteThreadAgentId(row.thread_id) === alias);
    if (match) return match.thread_id;
  }
  return null;
};

const readConversationThread = (
  db: OwnerDbReader,
  conversationId: string,
  threadId: string,
): ThreadRow | null => {
  if (!isPlacementThreadId(threadId)) return readThread(db, threadId);
  const resolved = placementAliasThreadId(db, threadId, conversationId);
  return resolved ? readThread(db, resolved) : null;
};

const readTurn = (db: OwnerDbReader, turnId: string): TurnRow | null =>
  db.one<TurnRow>("SELECT * FROM agent_turns WHERE turn_id = ?", turnId);

const clip = (value: string, max: number): string =>
  value.length > max ? `${value.slice(0, max - 1)}…` : value;

const sha256Hex = async (text: string): Promise<string> =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

const CARD_REPORT_MAX_CHARS = 2_000;

const agentLifecycleCard = (
  row: ThreadRow,
  outcome: { kind: "started" } | { kind: TerminalStatus; text?: string | null } | { kind: "waiting"; waitingFor: string },
): { sourceTurnId: string; card: CloudAgentLifecycleCard } => {
  const identity = { agentId: row.thread_id, attemptGeneration: row.attempt_generation };
  if (outcome.kind === "waiting") {
    return {
      sourceTurnId: `thread:${row.thread_id}:${row.attempt_generation}`,
      card: {
        type: "agent-lifecycle",
        eventId: `thread:${row.thread_id}:${row.attempt_generation}:waiting`,
        event: { type: "agent-progress", payload: { ...identity, statusText: `Waiting for ${outcome.waitingFor}` } },
      },
    };
  }
  const eventId = `thread:${row.thread_id}:${row.attempt_generation}:${outcome.kind === "started" ? "started" : "terminal"}`;
  const text =
    outcome.kind === "started"
      ? ""
      : clip(outcome.text?.trim() ?? "", CARD_REPORT_MAX_CHARS);
  return {
    sourceTurnId: `thread:${row.thread_id}:${row.attempt_generation}`,
    card: {
      type: "agent-lifecycle",
      eventId,
      event:
        outcome.kind === "started"
          ? {
              type: "agent-started",
              payload: { ...identity, description: row.description, agentType: row.agent_type },
            }
          : outcome.kind === "completed"
            ? { type: "agent-completed", payload: { ...identity, result: text, status: "completed" } }
            : {
                type: outcome.kind === "failed" ? "agent-failed" : "agent-canceled",
                payload: { ...identity, ...(text ? { error: text } : {}), status: outcome.kind },
              },
    },
  };
};

const journalConversationOf = (db: OwnerDbReader, row: ThreadRow): string | null => {
  const conversationId = row.origin_conversation_id ?? row.conversation_id;
  return db.one<{ conversation_id: string }>(
    "SELECT conversation_id FROM conversations WHERE conversation_id = ? AND deleted_at IS NULL",
    conversationId,
  )
    ? conversationId
    : null;
};

const postAgentLifecycleCard = async (
  ctx: OwnerContext,
  row: ThreadRow,
  outcome: Parameters<typeof agentLifecycleCard>[1],
): Promise<void> => {
  if (row.parent_thread_id !== null) return;
  const conversationId = journalConversationOf(ctx.db, row);
  if (!conversationId || !row.owner_generation) return;
  await ctx.host.postConversationCard({
    conversationId,
    ownerGeneration: row.owner_generation,
    ...agentLifecycleCard(row, outcome),
  });
};

const assertGeneration = async (ctx: OwnerContext, ownerGeneration: string): Promise<void> => {
  const snapshot = await ctx.host.snapshot();
  if (snapshot.ownerGeneration !== ownerGeneration) {
    throw new RpcError("CONFLICT", "This request started before the account data was reset.", {
      reason: OWNER_GENERATION_STALE,
    });
  }
  if (!snapshot.writable) {
    throw new RpcError("CONFLICT", "Account data is currently being reset or deleted.");
  }
};

const threadChanged = (threadId: string): RpcError =>
  new RpcError(
    "CONFLICT",
    `That cloud thread changed while this request was in flight. Refresh ${threadId} and try again.`,
    { reason: "thread_changed" },
  );

type DispatchJob = {
  threadId: string;
  turnId: string;
  attemptGeneration: number;
  attempt: number;
  availabilityRetries?: number;
};

const failAttempt = (db: OwnerDb, job: DispatchJob, message: string, now: number): void => {
  recordAgentChange(
    db,
    { threadId: job.threadId, turnId: job.turnId, kind: endedKind, source: "owner:dispatch", now },
    () => {
      db.run(
        "UPDATE agent_turns SET status = 'failed', updated_at = ? WHERE turn_id = ? AND status = 'running'",
        now,
        job.turnId,
      );
      db.run(
        `UPDATE agent_threads SET status = 'failed', error_message = ?, updated_at = ?
          WHERE thread_id = ? AND attempt_generation = ? AND status = 'running'`,
        clip(message, 2_000),
        now,
        job.threadId,
        job.attemptGeneration,
      );
    },
  );
};

const threadWorkspace = (
  thread: ThreadRow,
  dispatched: string | null | undefined,
): { workspace: AgentWorkspaceSize } | undefined => {
  const workspace = isAgentWorkspaceSize(thread.workspace) ? thread.workspace : dispatched;
  return isAgentWorkspaceSize(workspace) ? { workspace } : undefined;
};

const runDispatch = async (ctx: OwnerContext, job: DispatchJob): Promise<void> => {
  const thread = readThread(ctx.db, job.threadId);
  const turn = readTurn(ctx.db, job.turnId);
  if (
    !thread ||
    !turn ||
    thread.attempt_generation !== job.attemptGeneration ||
    thread.status !== "running" ||
    turn.status !== "running"
  ) {
    return;
  }
  const dispatchRow = ctx.db.one<{
    prompt: string;
    attachments: string | null;
    workspace: string | null;
  }>(
    "SELECT prompt, attachments, workspace FROM agent_dispatch_prompts WHERE turn_id = ?",
    turn.turn_id,
  );
  const prompt = dispatchRow?.prompt ?? thread.description;
  if (thread.executor_device_id) {
    await runDeviceDispatch(
      ctx,
      job,
      thread,
      turn,
      prompt,
      dispatchRow?.attachments,
    );
    return;
  }
  try {
    const execution = thread.execution_json
      ? (JSON.parse(thread.execution_json) as CloudExecutionSelection)
      : defaultAgentExecution((await ctx.host.snapshot()).execution);
    await ctx.host.dispatchAgentTurn({
      ownerGeneration: thread.owner_generation ?? "",
      conversationId: thread.conversation_id,
      threadId: thread.thread_id,
      turnId: turn.turn_id,
      attemptGeneration: thread.attempt_generation,
      clientMsgId: turn.client_msg_id ?? turn.turn_id,
      description: thread.description,
      prompt,
      execution,
      ...(thread.origin_device_id ? { originDeviceId: thread.origin_device_id } : {}),
      ...(thread.origin_conversation_id
        ? { originConversationId: thread.origin_conversation_id }
        : {}),
      ...(threadWorkspace(thread, dispatchRow?.workspace) ?? {}),
      lineage: threadLineage(ctx.db, thread),
      ...(thread.scheduled ? { scheduled: true as const } : {}),
    });
    ctx.db.run("DELETE FROM agent_dispatch_prompts WHERE turn_id = ?", turn.turn_id);
    recordAgentChange(
      ctx.db,
      {
        threadId: thread.thread_id,
        turnId: turn.turn_id,
        kind: "attempt_dispatched",
        key: `attempt_dispatched:${turn.turn_id}`,
        source: "owner:dispatch",
        detail: { executor: "cloud" },
        always: true,
        now: ctx.now,
      },
      () => undefined,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const retryable = !(error instanceof DispatchError) || error.retryable;
    if (retryable && job.attempt < DISPATCH_MAX_ATTEMPTS) {
      ctx.jobs.schedule(
        "agentThreads.dispatch",
        ctx.now + DISPATCH_RETRY_MS,
        { ...job, attempt: job.attempt + 1 },
        { id: `dispatch:${job.turnId}` },
      );
      return;
    }
    failAttempt(ctx.db, job, message, ctx.now);
    ctx.db.run("DELETE FROM agent_dispatch_prompts WHERE turn_id = ?", turn.turn_id);
  }
};

const recordSteered = (
  ctx: OwnerContext,
  threadId: string,
  turnId: string | null,
  messageId: string,
  source: string,
  detail: Record<string, unknown>,
): void => {
  recordAgentChange(
    ctx.db,
    {
      threadId,
      turnId,
      kind: "steered",
      key: `steered:${threadId}:${messageId}`,
      source,
      detail: { messageId, ...detail },
      always: true,
      now: ctx.now,
    },
    () => undefined,
  );
};

const offlineRefusal = (device: DeviceDestination, outcome: string): RpcError =>
  new RpcError(
    "CONFLICT",
    deviceOfflineText(
      {
        name: device.label?.trim() || device.deviceId,
        deviceId: device.deviceId,
        ...(device.lastSeenAt !== undefined ? { lastSeenAt: device.lastSeenAt } : {}),
      },
      outcome,
    ),
    { reason: DEVICE_OFFLINE_REASON },
  );

const RECONNECT_SETTLE_POLL_MS = 500;

const settledDestinations = async (ctx: OwnerContext, deviceId: string): Promise<DeviceDestination[]> => {
  const deadline = Date.now() + DEVICE_PRESENCE_RECONNECT_GRACE_MS + 1_000;
  for (;;) {
    const devices = await ctx.host.deviceDestinations();
    const target = findDeviceDestination(devices, deviceId);
    const remaining = deadline - Date.now();
    if (!target?.reconnecting || remaining <= 0) return devices;
    const waitMs = Math.min(RECONNECT_SETTLE_POLL_MS, remaining);
    if (ctx.host.waitForDeviceSettle) {
      await ctx.host.waitForDeviceSettle(target.deviceId, waitMs);
    } else {
      await Effect.runPromise(Effect.sleep(waitMs));
    }
  }
};

const assertDeviceOnline = async (ctx: OwnerContext, deviceId: string, outcome: string): Promise<void> => {
  const devices = await settledDestinations(ctx, deviceId).catch(() => undefined);
  const device = devices?.find((candidate) => candidate.deviceId === deviceId);
  if (device && !device.online) throw offlineRefusal(device, outcome);
};

const assertDeviceDestination = async (
  ctx: OwnerContext,
  targetDeviceId: string,
  requestingDeviceId?: string,
  options?: { refuseOffline?: true },
): Promise<{ deviceId: string; waiting: boolean }> => {
  const device = findDeviceDestination(
    options?.refuseOffline ? await settledDestinations(ctx, targetDeviceId) : await ctx.host.deviceDestinations(),
    targetDeviceId,
  );
  if (!device) {
    throw new RpcError(
      "NOT_FOUND",
      `No connected device has the id or name ${targetDeviceId}. Use "cloud" or a device_id from the connected devices list.`,
      { reason: "device_not_found" },
    );
  }
  if (requestingDeviceId && device.deviceId === requestingDeviceId) {
    throw new RpcError(
      "BAD_REQUEST",
      "That is the device this agent is already running on. Leave destination empty to run the work here.",
      { reason: "device_is_requester" },
    );
  }
  const name = device.label || device.deviceId;
  if (options?.refuseOffline && !device.online) throw offlineRefusal(device, "Nothing was started or queued.");
  if (device.remoteExecution === "declined") {
    throw new RpcError("CONFLICT", `${name} is set not to accept work from other devices.`, {
      reason: "device_remote_execution_declined",
    });
  }
  return {
    deviceId: device.deviceId,
    waiting:
      !device.remoteExecutionEnabled ||
      !device.online ||
      Boolean(device.availability && !device.availability.ready),
  };
};

const waitForAvailableDevice = (
  ctx: OwnerContext,
  turn: TurnRow,
  availabilityRetries: number,
): boolean => {
  if (!turn.thread_id || turn.attempt_generation === null) return false;
  if (ctx.now - turn.created_at >= DEVICE_AVAILABILITY_WAIT_MS) {
    log("info", "agent_device_wait_expired", { threadId: turn.thread_id, turnId: turn.turn_id, retries: availabilityRetries });
    return false;
  }
  if (availabilityRetries === 0) {
    log("info", "agent_device_wait_started", { threadId: turn.thread_id, turnId: turn.turn_id });
  }
  ctx.jobs.schedule(
    DISPATCH_JOB,
    ctx.now + deviceWaitDelay(availabilityRetries),
    {
      threadId: turn.thread_id,
      turnId: turn.turn_id,
      attemptGeneration: turn.attempt_generation,
      attempt: 1,
      availabilityRetries: availabilityRetries + 1,
    } satisfies DispatchJob,
    { id: `dispatch:${turn.turn_id}` },
  );
  return true;
};

const deviceWaitExpiredMessage = (message: string): string =>
  `${message} It did not come back within ${Math.round(DEVICE_AVAILABILITY_WAIT_MS / (24 * 60 * 60_000))} days, so this agent never started. send_message to it to try again (it waits for that computer again), or carry it on elsewhere with send_message's destination.`;

const waitingDeviceStanding = async (ctx: OwnerContext, deviceId: string): Promise<"away" | "gone" | "check"> => {
  const devices = await ctx.host.deviceDestinations().catch(() => undefined);
  if (!devices) return "check";
  const device = devices.find((candidate) => candidate.deviceId === resolveCurrentDeviceId(ctx.db, deviceId));
  if (!device) return "gone";
  return device.online ? "check" : "away";
};

const deviceReady = (ctx: OwnerContext, raw: unknown): { woke: number; scheduled: number } => {
  const { deviceId } = object({ deviceId: id(256) })(raw);
  let woke = 0;
  for (const job of ctx.db.all<{ id: string; payload: string }>(
    "SELECT id, payload FROM owner_jobs WHERE kind = ? AND run_at > ?",
    DISPATCH_JOB,
    ctx.now,
  )) {
    let payload: DispatchJob;
    try {
      payload = JSON.parse(job.payload) as DispatchJob;
    } catch {
      continue;
    }
    if (!payload?.availabilityRetries || typeof payload.threadId !== "string") continue;
    const thread = readThread(ctx.db, payload.threadId);
    if (!thread?.executor_device_id || resolveCurrentDeviceId(ctx.db, thread.executor_device_id) !== deviceId) continue;
    ctx.jobs.schedule(DISPATCH_JOB, ctx.now + woke, payload, { id: job.id });
    woke += 1;
  }
  const { scheduled } = flushDeviceCommands(ctx, { deviceId });
  if (woke > 0) log("info", "agent_device_wait_woken", { deviceId, woke });
  return { woke, scheduled };
};

const dispatchAttachments = (raw: string | null | undefined): string[] => {
  if (raw == null) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = undefined;
  }
  if (
    !Array.isArray(parsed) ||
    !parsed.every((entry): entry is string => typeof entry === "string" && entry.length > 0)
  ) {
    throw new DispatchError("The agent's stored attachment list is unreadable, so it was not started.", false);
  }
  return parsed;
};

const runDeviceDispatch = async (
  ctx: OwnerContext,
  job: DispatchJob,
  thread: ThreadRow,
  turn: TurnRow,
  prompt: string,
  storedAttachments: string | null | undefined,
): Promise<void> => {
  const standing = job.availabilityRetries ? await waitingDeviceStanding(ctx, thread.executor_device_id!) : "check";
  if (standing !== "check") {
    if (standing === "away" && waitForAvailableDevice(ctx, turn, job.availabilityRetries ?? 0)) return;
    ctx.db.run("DELETE FROM agent_dispatch_prompts WHERE turn_id = ?", turn.turn_id);
    await settleDeviceAttempt(
      ctx,
      turn.turn_id,
      "failed",
      {
        errorMessage:
          standing === "gone"
            ? "The computer this agent was waiting for is no longer connected to this account, so it never started. Carry it on elsewhere with send_message's destination."
            : deviceWaitExpiredMessage("The selected computer is offline."),
      },
      "owner:dispatch",
    );
    return;
  }
  try {
    const attachments = dispatchAttachments(storedAttachments);
    const { dispatchId } = await ctx.host.dispatchDeviceAgentTurn({
      ownerGeneration: thread.owner_generation ?? "",
      conversationId: thread.conversation_id,
      threadId: thread.thread_id,
      turnId: turn.turn_id,
      description: thread.description,
      prompt,
      targetDeviceId: thread.executor_device_id!,
      ...(thread.origin_device_id ? { requestingDeviceId: thread.origin_device_id } : {}),
      ...(thread.requested_model ? { model: thread.requested_model } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(job.availabilityRetries ? { requeue: job.availabilityRetries } : {}),
      lineage: threadLineage(ctx.db, thread),
      ...(thread.scheduled ? { scheduled: true as const } : {}),
      ...(owesStarter(ctx.db, thread.thread_id) ? { owesStarter: true as const } : {}),
    });
    recordAgentChange(
      ctx.db,
      {
        threadId: thread.thread_id,
        turnId: turn.turn_id,
        kind: "attempt_dispatched",
        key: `attempt_dispatched:${turn.turn_id}:${dispatchId}`,
        source: "owner:dispatch",
        detail: {
          executor: "device",
          executorDeviceId: thread.executor_device_id,
          dispatchId,
          ...(job.availabilityRetries ? { requeue: job.availabilityRetries } : {}),
        },
        now: ctx.now,
      },
      () => ctx.db.run("UPDATE agent_turns SET dispatch_id = ? WHERE turn_id = ?", dispatchId, turn.turn_id),
    );
  } catch (error) {
    let message = error instanceof Error ? error.message : String(error);
    if (error instanceof DispatchError && DEVICE_AVAILABILITY_CODES.has(error.code ?? "")) {
      if (waitForAvailableDevice(ctx, turn, job.availabilityRetries ?? 0)) return;
      message = deviceWaitExpiredMessage(message);
    }
    const retryable = !(error instanceof DispatchError) || error.retryable;
    if (retryable && job.attempt < DISPATCH_MAX_ATTEMPTS) {
      ctx.jobs.schedule(
        "agentThreads.dispatch",
        ctx.now + DISPATCH_RETRY_MS,
        { ...job, attempt: job.attempt + 1 },
        { id: `dispatch:${job.turnId}` },
      );
      return;
    }
    ctx.db.run("DELETE FROM agent_dispatch_prompts WHERE turn_id = ?", turn.turn_id);
    await settleDeviceAttempt(ctx, turn.turn_id, "failed", { errorMessage: message }, "owner:dispatch");
  }
};

const settleDeviceAttempt = async (
  ctx: OwnerContext,
  turnId: string,
  status: TerminalStatus,
  outcome: { resultJson?: string; errorMessage?: string },
  source: string,
): Promise<void> => {
  const turn = readTurn(ctx.db, turnId);
  if (!turn?.thread_id || TERMINAL_STATUSES.has(turn.status)) return;
  const errorMessage =
    status === "completed"
      ? null
      : clip(outcome.errorMessage?.trim() || `The agent ${status === "canceled" ? "was stopped" : "failed"}.`, 2_000);
  recordAgentChange(
    ctx.db,
    { threadId: turn.thread_id, turnId, kind: endedKind, outcome: status, source, now: ctx.now },
    () => {
      ctx.db.run("UPDATE agent_turns SET status = ?, updated_at = ? WHERE turn_id = ?", status, ctx.now, turnId);
      ctx.db.run("DELETE FROM agent_dispatch_prompts WHERE turn_id = ?", turnId);
      const current = readThread(ctx.db, turn.thread_id!);
      if (
        !current ||
        !current.executor_device_id ||
        current.attempt_generation !== turn.attempt_generation ||
        !ACTIVE_STATUSES.has(current.status)
      ) {
        return null;
      }
      ctx.db.run(
        `UPDATE agent_threads SET status = ?, result_json = ?, error_message = ?,
           origin_delivery_ack_at = NULL, updated_at = ?
         WHERE thread_id = ?`,
        status,
        outcome.resultJson ?? null,
        errorMessage,
        ctx.now,
        current.thread_id,
      );
      return current;
    },
  );
};

const deviceSettled = async (ctx: OwnerContext, raw: unknown): Promise<{ settled: boolean }> => {
  const args = object({
    turnId: id(),
    requeue: optional(number({ int: true, min: 0, max: 100_000 })),
    state: literal("completed", "failed", "canceled", "blocked"),
    resultJson: optional(string({ max: 1_000_000 })),
    errorCode: optional(string({ max: 128 })),
    errorMessage: optional(string({ max: 4_000 })),
  })(raw);
  const turn = readTurn(ctx.db, args.turnId);
  if (!turn || TERMINAL_STATUSES.has(turn.status)) return { settled: false };
  // The computer names the starter inputs its own ledger counts as answered by this run; credit exactly those.
  if (turn.thread_id) ackStarter(ctx.db, turn.thread_id, { cut: null, ids: starterAnsweredIn(args.resultJson) });
  const unavailable = args.state === "blocked" && DEVICE_AVAILABILITY_CODES.has(args.errorCode ?? "");
  if (unavailable && waitForAvailableDevice(ctx, turn, args.requeue ?? 0)) return { settled: false };
  const status: TerminalStatus = args.state === "blocked" ? "failed" : agentAttemptOutcomeOf({ status: args.state });
  const stopError = status === "canceled" ? endedError({ status, errorMessage: args.errorMessage ?? null, errorCode: args.errorCode ?? null }) : null;
  await settleDeviceAttempt(
    ctx,
    args.turnId,
    status,
    {
      ...(args.resultJson ? { resultJson: args.resultJson } : {}),
      ...(stopError
        ? { errorMessage: stopError }
        : args.errorMessage
        ? { errorMessage: unavailable ? deviceWaitExpiredMessage(args.errorMessage) : args.errorMessage }
        : args.state === "blocked"
          ? { errorMessage: "The selected computer did not accept the request." }
          : {}),
    },
    "gate",
  );
  return { settled: true };
};

const readCloudDeviceThread = (
  ctx: OwnerContext,
  args: { threadId: string; conversationId: string; ownerGeneration: string },
): ThreadRow => {
  const thread = readConversationThread(ctx.db, args.conversationId, args.threadId);
  if (!thread || !thread.executor_device_id || !conversationControls(thread, args)) {
    throw new RpcError("NOT_FOUND", "That device agent no longer exists.");
  }
  return thread;
};

const TASK_ACTIONS_PER_TEN_MINUTES = { spawn: 30, move: 30, stop: 60 } as const;

const enforceTaskRate = (ctx: OwnerContext, action: keyof typeof TASK_ACTIONS_PER_TEN_MINUTES, message: string): void => {
  if (isUncappedAccount(ctx.env, ctx.ownerId)) return;
  const count = TASK_ACTIONS_PER_TEN_MINUTES[action];
  enforceOwnerRateLimit(ctx.db, ctx.now, `agentThreads.${action}`, { count, windowMs: 10 * 60_000 }, message);
};

const spawnOnDeviceForCloud = async (ctx: OwnerContext, raw: unknown): Promise<AgentThreadControl> => {
  const args = object({
    ownerGeneration: generation,
    conversationId: id(),
    parentTurnId: id(),
    parentThreadId: optional(id()),
    clientMsgId: id(),
    targetDeviceId: id(256),
    description: string({ max: 2_000 }),
    prompt: string({ max: AGENT_PROMPT_MAX_CHARS }),
    model: optional(string({ max: 256 })),
    attachments: optional(
      array(string({ min: 1, max: 1_024 }), { max: TURN_ATTACHMENTS_MAX }),
    ),
  })(raw);
  assertPrompt(args.prompt, args.description);
  const attachments = (args.attachments ?? []).map((path) =>
    normalizeDrivePath(path),
  );
  const fingerprint = await sha256Hex(
    JSON.stringify([
      "device-agent-intent/v1",
      args.model ?? null,
      args.conversationId,
      args.parentTurnId,
      args.parentThreadId ?? null,
      args.targetDeviceId,
      args.description,
      args.prompt,
      attachments,
    ]),
  );
  const replay = replayAttempt(ctx.db, args.clientMsgId, fingerprint, args.ownerGeneration);
  if (replay) return replay;
  await assertGeneration(ctx, args.ownerGeneration);
  enforceTaskRate(ctx, "spawn", "Too many agents started at once. Wait a moment and try again.");
  const destination = await assertDeviceDestination(ctx, args.targetDeviceId, undefined, { refuseOffline: true });
  const raced = replayAttempt(ctx.db, args.clientMsgId, fingerprint, args.ownerGeneration);
  if (raced) return raced;
  assertNoStopAbove(ctx, args.parentThreadId);
  const threadId = newAgentThreadId();
  const turnId = crypto.randomUUID();
  const thread = recordAgentChange(
    ctx.db,
    {
      threadId,
      turnId,
      kind: "spawned",
      key: `spawned:${threadId}`,
      source: `cloud:${args.conversationId}`,
      detail: { executor: "device", ...(destination.waiting ? { waitingForDevice: true } : {}) },
      now: ctx.now,
    },
    () => {
      ctx.db.run(
        `INSERT INTO agent_threads
           (thread_id, conversation_id, owner_generation, parent_turn_id, parent_thread_id,
            executor_device_id, requested_model, description, placement, agent_type,
            attempt_generation, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'computer', 'general', 1, 'running', ?, ?)`,
        threadId,
        args.conversationId,
        args.ownerGeneration,
        args.parentTurnId,
        args.parentThreadId ?? null,
        destination.deviceId,
        args.model?.trim() || null,
        clip(args.description.trim(), 1_000),
        ctx.now,
        ctx.now,
      );
      const inserted = readThread(ctx.db, threadId)!;
      startAttempt(ctx, {
        thread: inserted,
        turnId,
        clientMsgId: args.clientMsgId,
        fingerprint,
        prompt: args.prompt,
        ...(attachments.length > 0 ? { attachments } : {}),
      });
      return inserted;
    },
  );
  return { ...control(thread), ...(destination.waiting ? { waitingForDevice: true } : {}) };
};

const deviceThreadForCloud = (ctx: OwnerContext, raw: unknown): AgentThreadSummary => {
  const args = object({ ownerGeneration: generation, conversationId: id(), threadId: id() })(raw);
  return summary(readCloudDeviceThread(ctx, args), ctx.ownerId);
};

const devicePresence = async (ctx: OwnerContext): Promise<Map<string, DeviceDestination>> => {
  try {
    return new Map((await ctx.host.deviceDestinations()).map((device) => [device.deviceId, device]));
  } catch {
    return new Map();
  }
};

const deviceLabels = async (ctx: OwnerContext): Promise<Map<string, string>> => {
  const labels = new Map<string, string>();
  try {
    for (const device of await ctx.host.deviceDestinations()) {
      if (device.label) labels.set(device.deviceId, device.label);
    }
  } catch {
    labels.clear();
  }
  return labels;
};

const continueDeviceForCloud = async (ctx: OwnerContext, raw: unknown): Promise<AgentThreadControl> => {
  const args = object({
    ownerGeneration: generation,
    conversationId: id(),
    threadId: id(),
    controlRequestId: id(),
    description: string({ max: 2_000 }),
    prompt: string({ max: AGENT_PROMPT_MAX_CHARS }),
  })(raw);
  assertPrompt(args.prompt, args.description);
  const fingerprint = await sha256Hex(
    JSON.stringify(["device-continue-intent/v1", args.threadId, args.description, args.prompt]),
  );
  const replay = replayAttempt(ctx.db, args.controlRequestId, fingerprint, args.ownerGeneration);
  if (replay) return replay;
  await assertGeneration(ctx, args.ownerGeneration);
  const thread = readCloudDeviceThread(ctx, args);
  const { result, waitingForDevice } = await controlAgent(ctx, {
    commandId: args.controlRequestId,
    kind: "message",
    thread,
    ownerGeneration: args.ownerGeneration,
    text: args.prompt,
    source: `cloud:${args.conversationId}`,
    detail: { requester: args.conversationId, controlRequestId: args.controlRequestId },
    next: { clientMsgId: args.controlRequestId, fingerprint },
    refuseOffline: true,
  });
  return {
    ...control(readThread(ctx.db, thread.thread_id)!),
    ...(waitingForDevice ? { waitingForDevice: true } : {}),
    delivery: agentMessageDelivery(result),
  };
};

const cancelDeviceForCloud = async (
  ctx: OwnerContext,
  raw: unknown,
): Promise<{ canceled: boolean; control: AgentThreadControl }> => {
  const args = object({
    ownerGeneration: generation,
    conversationId: id(),
    threadId: id(),
    controlRequestId: id(),
  })(raw);
  await assertGeneration(ctx, args.ownerGeneration);
  const thread = readCloudDeviceThread(ctx, args);
  await stopTree(ctx, {
    commandId: args.controlRequestId,
    thread,
    ownerGeneration: args.ownerGeneration,
    text: "",
    source: `cloud:${args.conversationId}`,
    detail: { requester: args.conversationId, via: "agentThreads.cancelOnDevice" },
  });
  return { canceled: true, control: control(readThread(ctx.db, thread.thread_id)!) };
};

const stopDeviceAttempt = async (
  ctx: OwnerContext,
  thread: ThreadRow,
  cancelRequestId: string,
  source: string,
): Promise<void> => {
  if (!ACTIVE_STATUSES.has(thread.status)) return;
  const turn = runningTurn(ctx.db, thread);
  if (!turn) return;
  ctx.jobs.cancel(`dispatch:${turn.turn_id}`);
  ctx.db.run("DELETE FROM agent_dispatch_prompts WHERE turn_id = ?", turn.turn_id);
  recordAgentChange(
    ctx.db,
    {
      threadId: thread.thread_id,
      turnId: turn.turn_id,
      kind: endedKind,
      outcome: "canceled",
      source,
      detail: { cancelRequestId, stopped: true },
      now: ctx.now,
    },
    () => {
      ctx.db.run(
        "UPDATE agent_turns SET status = 'canceled', updated_at = ? WHERE turn_id = ?",
        ctx.now,
        turn.turn_id,
      );
      ctx.db.run(
        `UPDATE agent_threads SET status = 'canceled', error_message = ?, updated_at = ?
          WHERE thread_id = ? AND attempt_generation = ? AND status = 'running'`,
        AGENT_STOPPED_REASON,
        ctx.now,
        thread.thread_id,
        thread.attempt_generation,
      );
    },
  );
  if (turn.dispatch_id) {
    await ctx.host.cancelDeviceAgentTurn({
      dispatchId: turn.dispatch_id,
      cancelRequestId,
      reason: AGENT_STOP_WIRE_REASON,
    });
  }
};

const recordStopRequested = (
  ctx: OwnerContext,
  thread: ThreadRow,
  key: string,
  source: string,
  detail: Record<string, unknown>,
): void => {
  recordAgentChange(
    ctx.db,
    { threadId: thread.thread_id, kind: "stop_requested", key, source, detail, always: true, now: ctx.now },
    () => undefined,
  );
};

const beginNextAttempt = (
  ctx: OwnerContext,
  thread: ThreadRow,
  input: {
    clientMsgId: string;
    fingerprint: string;
    prompt: string;
    source: string;
    detail?: Record<string, unknown>;
    sql: string;
  },
): ThreadRow => {
  const turnId = crypto.randomUUID();
  return recordAgentChange(
    ctx.db,
    {
      threadId: thread.thread_id,
      turnId,
      kind: startedKind,
      source: input.source,
      ...(input.detail ? { detail: input.detail } : {}),
      now: ctx.now,
    },
    () => {
      ctx.db.run(input.sql, thread.attempt_generation + 1, ctx.now, thread.thread_id);
      const continued = readThread(ctx.db, thread.thread_id)!;
      startAttempt(ctx, {
        thread: continued,
        turnId,
        clientMsgId: input.clientMsgId,
        fingerprint: input.fingerprint,
        prompt: input.prompt,
      });
      return continued;
    },
  );
};

const startAttempt = (
  ctx: OwnerContext,
  input: {
    thread: ThreadRow;
    turnId: string;
    clientMsgId: string;
    fingerprint: string;
    prompt: string;
    attachments?: readonly string[];
    workspace?: AgentWorkspaceSize;
  },
): void => {
  ctx.db.run(
    `INSERT INTO agent_turns
       (turn_id, thread_id, conversation_id, owner_generation, attempt_generation,
        status, client_msg_id, spawn_fingerprint, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'running', ?, ?, ?, ?)`,
    input.turnId,
    input.thread.thread_id,
    input.thread.conversation_id,
    input.thread.owner_generation,
    input.thread.attempt_generation,
    input.clientMsgId,
    input.fingerprint,
    ctx.now,
    ctx.now,
  );
  freezeTurnCut(ctx.db, {
    turnId: input.turnId,
    threadId: input.thread.thread_id,
    clientMsgId: input.clientMsgId,
    attempt: input.thread.attempt_generation,
  });
  ctx.db.run(
    "INSERT INTO agent_dispatch_prompts (turn_id, prompt, attachments, workspace) VALUES (?, ?, ?, ?)",
    input.turnId,
    input.prompt,
    input.attachments?.length ? JSON.stringify([...input.attachments]) : null,
    input.workspace ?? null,
  );
  ctx.jobs.schedule(
    "agentThreads.dispatch",
    ctx.now,
    {
      threadId: input.thread.thread_id,
      turnId: input.turnId,
      attemptGeneration: input.thread.attempt_generation,
      attempt: 1,
    } satisfies DispatchJob,
    { id: `dispatch:${input.turnId}` },
  );
  armLiveness(ctx.jobs, input.thread, ctx.now + LIVENESS_EVERY_MS);
};

const replayAttempt = (
  db: OwnerDbReader,
  clientMsgId: string,
  fingerprint: string,
  ownerGeneration: string,
): AgentThreadControl | null => {
  const turn = db.one<TurnRow>("SELECT * FROM agent_turns WHERE client_msg_id = ?", clientMsgId);
  if (!turn) return null;
  if (turn.owner_generation !== ownerGeneration || !turn.thread_id) {
    throw new RpcError("CONFLICT", "That request id was already used for a different agent request.");
  }
  if (turn.spawn_fingerprint !== fingerprint) {
    throw new RpcError("CONFLICT", "That request id was already used for a different agent request.", {
      reason: AGENT_REQUEST_ID_USED,
    });
  }
  const thread = readThread(db, turn.thread_id);
  if (!thread || thread.owner_generation !== ownerGeneration) {
    throw new RpcError("CONFLICT", "That request id was already used for a different agent request.");
  }
  return {
    threadId: thread.thread_id,
    conversationId: thread.conversation_id,
    attemptGeneration: turn.attempt_generation ?? thread.attempt_generation,
    threadUpdatedAt: turn.created_at,
    status: "running",
  };
};

const executionParser: Parser<CloudExecutionSelection> = (value, path = "") => {
  const parsed = parseCloudExecutionSelection(value);
  if (!parsed) throw new RpcError("BAD_REQUEST", `${path || "execution"} is invalid.`);
  return parsed;
};

const assertExecutionAvailable = async (
  ctx: OwnerContext,
  execution: CloudExecutionSelection,
): Promise<void> => {
  if (execution.engine === "stella") return;
  const snapshot = await ctx.host.snapshot();
  if (!snapshotAllowsExecution(snapshot, execution)) {
    throw new RpcError("CONFLICT", executionUnavailableMessage(execution));
  }
};

const assertPrompt = (prompt: string, description: string): void => {
  if (!prompt.trim() || prompt.length > AGENT_PROMPT_MAX_CHARS) {
    throw new RpcError("BAD_REQUEST", `The agent prompt must be 1 to ${AGENT_PROMPT_MAX_CHARS} characters.`);
  }
  if (!description.trim()) throw new RpcError("BAD_REQUEST", "The agent needs a description.");
};

type SpawnArgs = AgentThreadCalls["agentThreads.spawnFromDesktop"]["args"];

const spawnFromDesktop = async (ctx: OwnerContext, args: SpawnArgs): Promise<AgentThreadControl> => {
  if (!CLIENT_MSG_ID_PATTERN.test(args.clientMsgId)) {
    throw new RpcError("BAD_REQUEST", "That agent request could not be sent. Try again.");
  }
  assertPrompt(args.prompt, args.description);
  const fingerprint = await sha256Hex(
    JSON.stringify([
      "spawn-agent-intent/v3",
      args.conversationId ?? null,
      args.description,
      args.prompt,
      args.execution ?? null,
      args.originDeviceId,
      args.originConversationId,
      args.targetDeviceId ?? null,
      args.model ?? null,
      ...(args.parentThreadId ? [args.parentThreadId] : []),
      ...(args.workspace ? [`workspace:${args.workspace}`] : []),
    ]),
  );
  const replay = replayAttempt(ctx.db, args.clientMsgId, fingerprint, args.ownerGeneration);
  if (replay) return replay;
  await assertGeneration(ctx, args.ownerGeneration);
  enforceTaskRate(ctx, "spawn", "Too many cloud agents started at once. Wait a moment and try again.");
  const destination = args.targetDeviceId?.trim()
    ? await assertDeviceDestination(ctx, args.targetDeviceId.trim(), args.originDeviceId, { refuseOffline: true })
    : null;
  const targetDeviceId = destination?.deviceId ?? null;
  const lookupConversationId = args.conversationId ?? readMainConversationId(ctx.db);
  const conversation = lookupConversationId
    ? ctx.db.one<{ conversation_id: string }>(
        "SELECT conversation_id FROM conversations WHERE conversation_id = ? AND deleted_at IS NULL",
        lookupConversationId,
      )
    : null;
  if (args.conversationId && !conversation) {
    throw new RpcError("NOT_FOUND", "Conversation not found.", { reason: "conversation_not_found" });
  }
  const execution = args.execution ?? defaultAgentExecution((await ctx.host.snapshot()).execution);
  if (!targetDeviceId) await assertExecutionAvailable(ctx, execution);
  const raced = replayAttempt(ctx.db, args.clientMsgId, fingerprint, args.ownerGeneration);
  if (raced) return raced;
  assertNoStopAbove(ctx, args.parentThreadId);

  let conversationId = conversation?.conversation_id;
  if (!conversationId) {
    conversationId = crypto.randomUUID();
    ctx.db.run(
      `INSERT INTO conversations (conversation_id, title, created_at, updated_at, execution_json)
       VALUES (?, ?, ?, ?, ?)`,
      conversationId,
      clip(args.description.trim(), CONVERSATION_TITLE_MAX),
      ctx.now,
      ctx.now,
      JSON.stringify(execution),
    );
  } else {
    ctx.db.run(
      "UPDATE conversations SET updated_at = MAX(updated_at, ?), allow_empty = 0 WHERE conversation_id = ?",
      ctx.now,
      conversationId,
    );
  }
  const threadId = newAgentThreadId();
  const turnId = crypto.randomUUID();
  const createdConversationId = conversationId;
  const thread = recordAgentChange(
    ctx.db,
    {
      threadId,
      turnId,
      kind: "spawned",
      key: `spawned:${threadId}`,
      source: `device:${args.originDeviceId}`,
      detail: {
        executor: targetDeviceId ? "device" : "cloud",
        ...(destination?.waiting ? { waitingForDevice: true } : {}),
      },
      now: ctx.now,
    },
    () => {
      ctx.db.run(
        `INSERT INTO agent_threads
           (thread_id, conversation_id, owner_generation, parent_thread_id, origin_device_id, origin_conversation_id,
            executor_device_id, requested_model, description, placement, agent_type, execution_json,
            workspace, attempt_generation, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'general', ?, ?, 1, 'running', ?, ?)`,
        threadId,
        createdConversationId,
        args.ownerGeneration,
        args.parentThreadId ?? null,
        args.originDeviceId,
        args.originConversationId,
        targetDeviceId,
        targetDeviceId ? (args.model?.trim() || null) : null,
        clip(args.description.trim(), 1_000),
        targetDeviceId ? "computer" : "cloud",
        JSON.stringify(execution),
        args.workspace ?? null,
        ctx.now,
        ctx.now,
      );
      const inserted = readThread(ctx.db, threadId)!;
      startAttempt(ctx, {
        thread: inserted,
        turnId,
        clientMsgId: args.clientMsgId,
        fingerprint,
        prompt: args.prompt,
        ...(!targetDeviceId && args.workspace ? { workspace: args.workspace } : {}),
      });
      return inserted;
    },
  );
  return { ...control(thread), ...(destination?.waiting ? { waitingForDevice: true } : {}) };
};

type HandoffArgs = AgentThreadCalls["agentThreads.handoff"]["args"];
type HandoffResult = AgentThreadCalls["agentThreads.handoff"]["result"];

type MoveFrom = { kind: "device"; deviceId: string } | { kind: "cloud" };

type MoveInput = Omit<HandoffArgs, "fromDeviceId"> & {
  from: MoveFrom;
  notRunning?: "continue";
  source?: string;
  detail?: Record<string, unknown>;
};

const CLOUD_DESTINATION = "cloud";

const moveFenced = (db: OwnerDbReader, moveId: string): boolean =>
  db.one<{ found: number }>("SELECT 1 AS found FROM agent_move_fences WHERE move_id = ?", moveId) !== null;

const assertMoveUnfenced = (db: OwnerDbReader, moveId: string): void => {
  if (moveFenced(db, moveId)) {
    throw new RpcError("CONFLICT", "This move was settled as not carried out, so nothing moved.", { reason: AGENT_MOVE_FENCED });
  }
};

type SettleMoveArgs = AgentThreadCalls["agentThreads.settleMove"]["args"];

const settleMove = async (ctx: OwnerContext, args: SettleMoveArgs): Promise<AgentMoveSettlement> => {
  if (!CONTROL_REQUEST_ID_PATTERN.test(args.moveId)) {
    throw new RpcError("BAD_REQUEST", "That move id is not valid.");
  }
  await assertGeneration(ctx, args.ownerGeneration);
  const labels = await deviceLabels(ctx);
  const turn = ctx.db.one<TurnRow>("SELECT * FROM agent_turns WHERE client_msg_id = ?", args.moveId);
  if (turn) {
    if (turn.owner_generation !== args.ownerGeneration || turn.thread_id !== args.threadId) {
      throw new RpcError("CONFLICT", "That request id was already used for a different agent request.");
    }
    const event = ctx.db.one<{ detail: string | null }>(
      "SELECT detail FROM agent_workflow_events WHERE thread_id = ? AND turn_id = ? AND kind IN ('attempt_started', 'resumed') ORDER BY seq ASC LIMIT 1",
      turn.thread_id,
      turn.turn_id,
    );
    const detail = event?.detail ? (JSON.parse(event.detail) as { moved?: { to?: unknown }; outside?: { where?: unknown } }) : undefined;
    const to = typeof detail?.moved?.to === "string" ? detail.moved.to : undefined;
    const where =
      typeof detail?.outside?.where === "string"
        ? detail.outside.where
        : to === CLOUD_DESTINATION
          ? "in Stella's cloud"
          : to
            ? `on ${labels.get(to) ?? "another computer"}`
            : "where it was moved";
    return { outcome: "moved", where };
  }
  ctx.db.run(
    "INSERT INTO agent_move_fences (move_id, thread_id, created_at) VALUES (?, ?, ?) ON CONFLICT (move_id) DO NOTHING",
    args.moveId,
    args.threadId,
    ctx.now,
  );
  ctx.db.run("DELETE FROM agent_move_fences WHERE created_at < ?", ctx.now - COMMAND_TTL_MS);
  console.log(JSON.stringify({ event: "agent_move_fenced", threadId: args.threadId, moveId: args.moveId }));
  return { outcome: "refused", reason: AGENT_MOVE_FENCED };
};

const moveThread = async (ctx: OwnerContext, args: MoveInput): Promise<HandoffResult> => {
  if (!CONTROL_REQUEST_ID_PATTERN.test(args.handoffId)) {
    throw new RpcError("BAD_REQUEST", "That move could not be sent. Try again.");
  }
  assertPrompt(args.prompt, "move");
  const toCloud = args.targetDeviceId.trim().toLowerCase() === CLOUD_DESTINATION;
  const fromKey = args.from.kind === "device" ? args.from.deviceId : CLOUD_DESTINATION;
  const fingerprint = await sha256Hex(
    JSON.stringify([
      "agent-handoff/v2",
      args.threadId,
      fromKey,
      toCloud ? CLOUD_DESTINATION : args.targetDeviceId,
      args.prompt,
      args.model ?? null,
      args.execution ?? null,
    ]),
  );
  const labels = await deviceLabels(ctx);
  const whereOf = (deviceId: string) =>
    deviceId === CLOUD_DESTINATION ? "in Stella's cloud" : `on ${labels.get(deviceId) ?? "another computer"}`;
  const replay = replayAttempt(ctx.db, args.handoffId, fingerprint, args.ownerGeneration);
  if (replay) return { ...replay, where: whereOf(toCloud ? CLOUD_DESTINATION : args.targetDeviceId) };
  assertMoveUnfenced(ctx.db, args.handoffId);
  await assertGeneration(ctx, args.ownerGeneration);
  const thread = readThread(ctx.db, args.threadId);
  if (
    !thread ||
    thread.owner_generation !== args.ownerGeneration ||
    (thread.conversation_id !== args.conversationId && thread.origin_conversation_id !== args.conversationId)
  ) {
    throw new RpcError("NOT_FOUND", "Stella's cloud has no record of this agent, so it can't move.", {
      reason: "thread_not_found",
    });
  }
  const executor = threadExecutor(thread);
  const holds =
    args.from.kind === "device"
      ? (executor.kind === "dispatch" || executor.kind === "local") && executor.deviceId === args.from.deviceId
      : executor.kind === "cloud" || executor.kind === "harness";
  if (!holds) {
    throw new RpcError("CONFLICT", "This agent doesn't run where the move was asked from.", { reason: "not_holder" });
  }
  if (!ACTIVE_STATUSES.has(thread.status) && args.notRunning !== "continue") {
    throw new RpcError("CONFLICT", `This agent is ${thread.status}, so it doesn't move.`, { reason: "thread_not_running" });
  }
  const fromLabel = args.from.kind === "device" ? (labels.get(args.from.deviceId) ?? args.from.deviceId) : "Stella's cloud";
  let target: { holder: string; where: string; name: string; sql: () => void };
  if (toCloud) {
    if (args.from.kind === "cloud") {
      throw new RpcError("BAD_REQUEST", "The agent already runs in the cloud.", { reason: "device_is_holder" });
    }
    const execution = args.execution ?? defaultAgentExecution((await ctx.host.snapshot()).execution);
    target = {
      holder: AGENT_LOG_CLOUD_HOLDER,
      where: "in Stella's cloud",
      name: "Stella's cloud",
      sql: () =>
        ctx.db.run(
          `UPDATE agent_threads SET executor_device_id = NULL, harness = NULL, placement = 'cloud',
             execution_json = ?, requested_model = ? WHERE thread_id = ?`,
          JSON.stringify(execution),
          args.model?.trim() || thread.requested_model,
          thread.thread_id,
        ),
    };
  } else {
    if (args.from.kind === "device" && args.targetDeviceId === args.from.deviceId) {
      throw new RpcError("BAD_REQUEST", "The agent already runs on that computer.", { reason: "device_is_holder" });
    }
    const device = findDeviceDestination(await settledDestinations(ctx, args.targetDeviceId), args.targetDeviceId);
    if (!device) {
      throw new RpcError("NOT_FOUND", `No connected device has the id or name ${args.targetDeviceId}.`, {
        reason: "device_not_found",
      });
    }
    const name = device.label?.trim() || device.deviceId;
    if (!device.online) {
      throw offlineRefusal(device, "The agent can't move there now, and nothing moved.");
    }
    if (device.updating) {
      throw new RpcError(
        "CONFLICT",
        `${name} is restarting for an update and is back in moments; nothing moved. Try the move again shortly (it has up to ${DEVICE_PRESENCE_RESTART_GRACE_MS / 1000} s to come back).`,
        { reason: "device_updating", retryable: true },
      );
    }
    if (device.remoteExecution === "declined" || !device.remoteExecutionEnabled) {
      throw new RpcError("CONFLICT", `${name} doesn't take work from other devices.`, {
        reason: "device_remote_execution_declined",
      });
    }
    if (device.availability && !device.availability.ready) {
      throw new RpcError("CONFLICT", `${name} isn't ready to take work yet.`, { reason: "device_not_ready" });
    }
    target = {
      holder: agentLogDeviceHolder(device.deviceId),
      where: `on ${name}`,
      name,
      sql: () =>
        ctx.db.run(
          "UPDATE agent_threads SET executor_device_id = ?, harness = NULL, requested_model = ?, placement = 'computer' WHERE thread_id = ?",
          device.deviceId,
          args.model?.trim() || thread.requested_model,
          thread.thread_id,
        ),
    };
  }
  const raced = replayAttempt(ctx.db, args.handoffId, fingerprint, args.ownerGeneration);
  if (raced) return { ...raced, where: target.where };
  if (executor.kind === "cloud") await settleCloudAgentLog(ctx, thread.thread_id);
  assertMoveUnfenced(ctx.db, args.handoffId);
  const current = readThread(ctx.db, thread.thread_id);
  if (!current || current.attempt_generation !== thread.attempt_generation || current.status !== thread.status) {
    throw threadChanged(thread.thread_id);
  }
  if (stopPending(ctx.db, thread.thread_id, "")) {
    throw new RpcError("CONFLICT", "This agent is being stopped, so it doesn't move.", { reason: "thread_not_running" });
  }
  setAgentLogHolder(ctx.db, {
    threadId: thread.thread_id,
    conversationId: thread.conversation_id,
    holder: target.holder,
    ...(args.cwd ? { cwd: args.cwd } : {}),
    now: ctx.now,
  });
  target.sql();
  markScheduled(ctx.db, thread.thread_id, args.scheduled);
  // What the computer's ledger names as answered is credited exactly; then what it still owes is carried.
  if ("starterAnswered" in args && args.starterAnswered?.length) ackStarter(ctx.db, thread.thread_id, { cut: null, ids: args.starterAnswered });
  if ("starterDebt" in args && args.starterDebt === "owed") noteCarriedStarterDebt(ctx.db, thread.thread_id, args.handoffId, ctx.now);
  // The computer settled up to what its run had read: credit the attempt it is leaving, not what reached it since.
  else if ("starterDebt" in args && args.starterDebt === "settled") ackStarter(ctx.db, thread.thread_id, attemptCredit(ctx.db, thread.thread_id, thread.attempt_generation));
  const continued = beginNextAttempt(ctx, readThread(ctx.db, thread.thread_id)!, {
    clientMsgId: args.handoffId,
    fingerprint,
    prompt: args.prompt,
    source: args.source ?? (args.from.kind === "device" ? `device:${args.from.deviceId}` : "cloud:agent"),
    detail: {
      executor: toCloud ? "cloud" : "device",
      moved: { from: fromKey, to: toCloud ? CLOUD_DESTINATION : args.targetDeviceId },
      ...args.detail,
    },
    sql: `UPDATE agent_threads SET attempt_generation = ?, status = 'running', result_json = NULL, error_message = NULL,
            origin_delivery_ack_at = NULL, updated_at = ? WHERE thread_id = ?`,
  });
  console.log(JSON.stringify({ event: "agent_thread_moved", threadId: thread.thread_id, from: fromLabel, to: target.name }));
  return { ...control(continued), where: target.where };
};

const settleCloudAgentLog = async (ctx: OwnerContext, threadId: string): Promise<void> => {
  const settled = await ctx.host.settleCloudAgentLog({ threadId }).catch(() => null);
  if (settled?.pending === 0) return;
  throw new RpcError(
    "UNAVAILABLE",
    "This agent's latest messages are still being saved in Stella's cloud, so it didn't move yet. Try the move again shortly.",
    { reason: "agent_log_settling", retryable: true },
  );
};

const handoffThread = async (ctx: OwnerContext, args: HandoffArgs): Promise<HandoffResult> => {
  const { fromDeviceId, ...rest } = args;
  return await moveThread(ctx, { ...rest, from: { kind: "device", deviceId: fromDeviceId } });
};

type MoveArgs = AgentThreadCalls["agentThreads.move"]["args"];
type MoveResult = AgentThreadCalls["agentThreads.move"]["result"];
type MoveFacts = Pick<MoveResult, "from" | "history" | "stoppedThere" | "cwd">;
type MoveReceipt = MoveFacts & Pick<MoveResult, "where" | "to">;

const MOVED_TURN_CANCEL_JOB = "agentThreads.cancelMovedTurn";
const LATE_STOP_JOB = "agentThreads.stopLateChild";
const MAX_STOP_PASSES = 8;
const LATE_STOP_RECHECK_MS = 2_000;
const STOP_FENCE_MAX_MS = 15 * 60_000;

const outsideMoveRequest = async (args: MoveArgs): Promise<string> =>
  await sha256Hex(
    JSON.stringify(["agent-move/v1", args.threadId.trim(), args.targetDeviceId.trim(), args.prompt, args.model?.trim() || null]),
  );

const moveReplay = (ctx: OwnerContext, args: MoveArgs, request: string): MoveResult | null => {
  const turn = ctx.db.one<TurnRow>("SELECT * FROM agent_turns WHERE client_msg_id = ?", args.moveId);
  if (!turn) return null;
  const event = ctx.db.one<{ detail: string | null }>(
    "SELECT detail FROM agent_workflow_events WHERE thread_id = ? AND turn_id = ? AND kind IN ('attempt_started', 'resumed') ORDER BY seq ASC LIMIT 1",
    turn.thread_id,
    turn.turn_id,
  );
  const detail = event?.detail ? (JSON.parse(event.detail) as { outside?: MoveReceipt; request?: unknown }) : undefined;
  const thread = turn.thread_id ? readThread(ctx.db, turn.thread_id) : null;
  if (!detail?.outside || !thread || thread.owner_generation !== args.ownerGeneration || thread.thread_id !== turn.thread_id) {
    throw new RpcError("CONFLICT", "That request id was already used for a different agent request.");
  }
  if (typeof detail.request === "string" && detail.request !== request) {
    throw new RpcError("CONFLICT", "That move id was already used for a move with other messages; these messages did not go with it.", {
      reason: AGENT_REQUEST_ID_MISMATCH,
    });
  }
  return {
    threadId: thread.thread_id,
    conversationId: thread.conversation_id,
    attemptGeneration: turn.attempt_generation ?? thread.attempt_generation,
    threadUpdatedAt: turn.created_at,
    status: "running",
    ...detail.outside,
  };
};

const runsOnClaudeCode = (thread: ThreadCard): boolean => /^claude-code(?:\/|$)/u.test(thread.requested_model?.trim() ?? "");

const claudeSignInGone = (device: DeviceDestination | undefined, thread: ThreadCard): boolean =>
  device?.online === true &&
  runsOnClaudeCode(thread) &&
  deviceEngineSignIns(device.availability?.capabilities)?.includes("claude-code") === false;

const unavailableBecause = (
  device: DeviceDestination | undefined,
  thread: ThreadRow,
): AgentMoveReason | null => {
  if (!device) return "gone";
  if (!device.online) return "offline";
  if (device.remoteExecution === "declined" || !device.remoteExecutionEnabled) return "declined";
  if (device.availability && !device.availability.ready) return "not_ready";
  if (thread.hold_reason !== null) return "usage_limit";
  if (claudeSignInGone(device, thread)) return "not_ready";
  return null;
};

const executionForCloudMove = async (
  ctx: OwnerContext,
  thread: ThreadRow,
  requested: CloudExecutionSelection | undefined,
): Promise<CloudExecutionSelection> => {
  const snapshot = await ctx.host.snapshot();
  const fallback = requested ?? defaultAgentExecution(snapshot.execution);
  const candidates: CloudExecutionSelection[] = [];
  if (thread.requested_model) {
    try {
      candidates.push(resolveCloudSpawnExecution(thread.requested_model, fallback));
    } catch {
      candidates.length = 0;
    }
  }
  candidates.push(fallback);
  const usable = candidates.find((execution) => snapshotAllowsExecution(snapshot, execution));
  if (usable) return usable;
  throw new RpcError("CONFLICT", executionUnavailableMessage(candidates[0]!));
};

// Concurrent retries can both wake the same packed helper, observe the old
// holder and then race the generation check. Share only identical calls until
// the durable receipt takes over; changed arguments still take the normal
// conflict path. The entire post-move bookkeeping must run just once, too.
const moveFromOutside = async (ctx: OwnerContext, args: MoveArgs): Promise<MoveResult> => {
  const key = "agentThreads.move:" + JSON.stringify(args);
  const pending = ctx.db.memory?.get(key) as Promise<MoveResult> | undefined;
  if (pending) return await pending;
  const moving = performOutsideMove(ctx, args);
  ctx.db.memory?.set(key, moving);
  try {
    return await moving;
  } finally {
    ctx.db.memory?.delete(key);
  }
};

const performOutsideMove = async (ctx: OwnerContext, args: MoveArgs): Promise<MoveResult> => {
  if (!CONTROL_REQUEST_ID_PATTERN.test(args.moveId)) {
    throw new RpcError("BAD_REQUEST", "That move could not be sent. Try again.");
  }
  const request = await outsideMoveRequest(args);
  const replay = moveReplay(ctx, args, request);
  if (replay) return replay;
  await assertGeneration(ctx, args.ownerGeneration);
  enforceTaskRate(ctx, "move", "Too many moves. Wait a moment and try again.");
  const requested = args.threadId.trim();
  const thread = readConversationThread(ctx.db, args.conversationId, requested);
  if (!thread || thread.owner_generation !== args.ownerGeneration || !conversationControls(thread, args)) {
    throw new RpcError("NOT_FOUND", `No agent you started has the thread_id ${requested}.`, { reason: "move_target_not_found" });
  }
  if (args.requesterThreadId && !startedBy(ctx.db, thread, args.requesterThreadId)) {
    throw new RpcError("FORBIDDEN", `${requested} is not an agent you started, so you can't move it.`, {
      reason: "move_target_not_started_by_requester",
    });
  }
  const executor = threadExecutor(thread);
  if (executor.kind === "cloud" || executor.kind === "harness") {
    throw new RpcError(
      "CONFLICT",
      `${requested} runs in Stella's cloud, which is always available, so nothing moved. To have it carry on somewhere else, ask it with send_message to move itself with switch_to.`,
      { reason: "move_from_cloud" },
    );
  }
  if (executor.kind === "local" || !executor.deviceId) {
    throw new RpcError(
      "CONFLICT",
      `${requested} runs inside Stella on the computer that started it and moves only from there, so nothing moved. Ask it with send_message to move itself with switch_to.`,
      { reason: "thread_local_to_device" },
    );
  }
  const devices = await ctx.host.deviceDestinations();
  const fromDeviceId = resolveCurrentDeviceId(ctx.db, executor.deviceId);
  const presence = devices.find((device) => device.deviceId === fromDeviceId);
  const name = presence?.label?.trim() || "its computer";
  const why = unavailableBecause(presence, thread);
  if (!why) {
    throw new RpcError(
      "CONFLICT",
      `${name} is online and can carry ${requested} on itself, so nothing moved. To move it anyway, ask it with send_message to move itself with switch_to; it saves its work first.`,
      { reason: "device_online" },
    );
  }
  const synced = ctx.db.one<{ entries: number; synced_at: number | null }>(
    'SELECT entries, synced_at FROM history_routes WHERE thread_id = ?', thread.thread_id,
  ) ?? ctx.db.one<{ entries: number; synced_at: number | null }>(
    "SELECT COUNT(*) AS entries, MAX(created_at) AS synced_at FROM agent_log_records WHERE thread_id = ?",
    thread.thread_id,
  );
  const cwd = ctx.db.one<{ cwd: string | null }>(
    "SELECT cwd FROM agent_log_holders WHERE thread_id = ? AND holder = ? AND cwd_holder = holder",
    thread.thread_id,
    agentLogDeviceHolder(fromDeviceId),
  )?.cwd;
  const running = ctx.db.one<TurnRow>(
    `SELECT * FROM agent_turns WHERE thread_id = ? AND attempt_generation = ?
       AND status IN ('running', 'waiting_for_user') ORDER BY created_at DESC LIMIT 1`,
    thread.thread_id,
    thread.attempt_generation,
  );
  const unstarted = running
    ? ctx.db.one<{ prompt: string; attachments: string | null }>(
        "SELECT prompt, attachments FROM agent_dispatch_prompts WHERE turn_id = ?",
        running.turn_id,
      )
    : null;
  const facts: MoveFacts = {
    from: { name, why, ...(presence?.lastSeenAt !== undefined ? { lastSeenAt: presence.lastSeenAt } : {}) },
    history: { entries: synced?.entries ?? 0, ...(synced?.synced_at ? { syncedAt: synced.synced_at } : {}) },
    stoppedThere: running !== null && unstarted === null,
    ...(cwd ? { cwd } : {}),
  };
  const toCloud = args.targetDeviceId.trim().toLowerCase() === CLOUD_DESTINATION;
  const target = toCloud ? undefined : findDeviceDestination(devices, args.targetDeviceId.trim());
  if (!toCloud && !target) {
    throw new RpcError("NOT_FOUND", `No connected device has the id or name ${args.targetDeviceId.trim()}. Nothing moved.`, {
      reason: "device_not_found",
    });
  }
  const ends = moveEnds(
    { name, deviceId: fromDeviceId },
    target ? { name: target.label?.trim() || target.deviceId, deviceId: target.deviceId } : { name: "Stella's cloud", deviceId: CLOUD_DESTINATION },
  );
  const receipt: MoveReceipt = {
    ...facts,
    where: ends.where,
    to: target ? { kind: "device", deviceId: target.deviceId } : { kind: "cloud" },
  };
  const execution = toCloud ? await executionForCloudMove(ctx, thread, args.execution) : undefined;
  const mover = args.requesterThreadId ? readThread(ctx.db, args.requesterThreadId) : null;
  const moved = await moveThread(ctx, {
    ownerGeneration: args.ownerGeneration,
    handoffId: args.moveId,
    threadId: thread.thread_id,
    conversationId: args.conversationId,
    targetDeviceId: target?.deviceId ?? CLOUD_DESTINATION,
    prompt: relocatedAgentBrief({
      ...ends,
      ...(mover ? { by: { label: mover.description || "An agent", threadId: mover.thread_id } } : {}),
      why: AGENT_MOVE_REASON_TEXT[why],
      entries: facts.history.entries,
      ...(facts.cwd ? { cwd: facts.cwd } : {}),
      message: args.prompt,
      ...(unstarted ? { unstarted: unstarted.prompt, unstartedAttachments: unstarted.attachments !== null } : {}),
    }),
    ...(execution ? { execution } : {}),
    ...(args.model?.trim() ? { model: args.model.trim() } : {}),
    from: { kind: "device", deviceId: executor.deviceId },
    notRunning: "continue",
    source: `${ctx.caller ? "client" : "cloud"}:${args.conversationId}`,
    detail: { via: "agentThreads.move", requester: args.requesterThreadId ?? args.conversationId, outside: receipt, request },
  });
  supersedeHeldStops(ctx, thread.thread_id, args.moveId);
  let rerouted = 0;
  for (const pending of ctx.db.all<{ command_id: string }>(
    "SELECT command_id FROM agent_commands WHERE thread_id = ? AND state = 'pending' AND kind IN ('message', 'resume') ORDER BY created_at ASC",
    thread.thread_id,
  )) {
    ctx.jobs.schedule(COMMAND_JOB, ctx.now + rerouted, { messageId: pending.command_id }, { id: commandJobId(pending.command_id) });
    rerouted += 1;
  }
  if (running) {
    ctx.jobs.cancel(`dispatch:${running.turn_id}`);
    ctx.db.run("DELETE FROM agent_dispatch_prompts WHERE turn_id = ?", running.turn_id);
    recordAgentChange(
      ctx.db,
      {
        threadId: thread.thread_id,
        turnId: running.turn_id,
        kind: endedKind,
        outcome: "canceled",
        source: `owner:move:${args.moveId}`,
        detail: { movedTo: moved.where, why },
        now: ctx.now,
      },
      () =>
        ctx.db.run(
          "UPDATE agent_turns SET status = 'canceled', updated_at = ? WHERE turn_id = ? AND status IN ('running', 'waiting_for_user')",
          ctx.now,
          running.turn_id,
        ),
    );
    ctx.jobs.schedule(
      MOVED_TURN_CANCEL_JOB,
      ctx.now,
      { turnId: running.turn_id, cancelRequestId: args.moveId },
      { id: `moved-cancel:${running.turn_id}` },
    );
  }
  console.log(JSON.stringify({ event: "agent_thread_moved_from_outside", threadId: thread.thread_id, why, to: moved.where }));
  return { ...moved, ...receipt };
};

const cancelMovedTurn = async (ctx: OwnerContext, payload: unknown): Promise<void> => {
  const { turnId, cancelRequestId, reason } = payload as { turnId?: unknown; cancelRequestId?: unknown; reason?: unknown };
  if (typeof turnId !== "string" || typeof cancelRequestId !== "string") return;
  const dispatchId = readTurn(ctx.db, turnId)?.dispatch_id;
  if (!dispatchId) return;
  await ctx.host.cancelDeviceAgentTurn({
    dispatchId,
    cancelRequestId,
    reason: reason === MODEL_SWITCH_CANCEL_REASON ? MODEL_SWITCH_CANCEL_REASON : AGENT_STOP_WIRE_REASON,
  });
};


const DIRECTORY_AGENTS_RECENT = 50;
const DIRECTORY_SESSIONS_RECENT = 20;
const LIVE_STATUSES_SQL = agentStatusSqlList(LIVE_STORED_AGENT_STATUSES);
/**
 * For `status IN ${…}` in a query. An account made before 'resuming' went still has it in the live indexes' condition,
 * and SQLite uses such an index only for a query that names the same list; without it every agent of the chat is read.
 */
const LIVE_ROWS_SQL = `${LIVE_STATUSES_SQL} AND status IN ('running', 'resuming', 'waiting_for_user')`;
const LIVE_STATUSES = new Set<string>(LIVE_STORED_AGENT_STATUSES);
export const DIRECTORY_THREAD_IDS_MAX = 200;
const DIRECTORY_THREAD_IDS_PER_QUERY = 50;
const AGENT_MESSAGE_RECEIPT_TTL_MS = 24 * 60 * 60_000;

type ThreadExecutor =
  | { kind: "cloud" }
  | { kind: "harness" }
  | { kind: "dispatch"; deviceId: string }
  | { kind: "local"; deviceId: string | null };

const threadExecutor = (row: ThreadCard): ThreadExecutor =>
  row.executor_device_id
    ? { kind: "dispatch", deviceId: row.executor_device_id }
    : row.placement === "computer"
      ? { kind: "local", deviceId: row.origin_device_id }
      : row.harness !== null
        ? { kind: "harness" }
        : { kind: "cloud" };

const threadDeviceId = (row: ThreadCard): string | null => {
  const executor = threadExecutor(row);
  return executor.kind === "cloud" || executor.kind === "harness" ? null : executor.deviceId;
};

type DirectoryResult = AgentThreadCalls["agentThreads.directory"]["result"];

/** The long call each of these live threads is in, if any: the call its newest log record left open. */
const openCallsOf = (db: OwnerDbReader, threadIds: string[], now: number): Map<string, CurrentToolCall> => {
  const calls = new Map<string, CurrentToolCall>();
  if (threadIds.length === 0) return calls;
  const open = db.all<{ thread_id: string; tool: string | null; since: number | null }>(
    `SELECT i.value AS thread_id,
            CASE WHEN h.thread_id IS NOT NULL THEN h.tool ELSE
              (SELECT json_extract(part.value, '$.name') FROM json_each(r.payload_json, '$.content') part
                WHERE part.type = 'object' AND json_extract(part.value, '$.type') = 'toolCall'
                  AND json_type(part.value, '$.name') = 'text'
                ORDER BY part.id LIMIT 1) END AS tool,
            CASE WHEN h.thread_id IS NOT NULL THEN h.since
              WHEN json_type(r.payload_json, '$.timestamp') IN ('integer', 'real') THEN json_extract(r.payload_json, '$.timestamp')
              ELSE r.created_at END AS since
       FROM json_each(?) i
       LEFT JOIN history_routes h ON h.thread_id = i.value
       LEFT JOIN agent_log_records r ON h.thread_id IS NULL AND r.thread_id = i.value
        AND r.seq = (SELECT seq FROM agent_log_records
                      WHERE thread_id = i.value AND role <> 'checkpoint' ORDER BY seq DESC LIMIT 1)
        AND r.role = 'assistant' AND r.segment IS NULL
        AND CASE WHEN json_valid(r.payload_json) THEN json_type(r.payload_json, '$.content') = 'array' END`,
    JSON.stringify(threadIds),
  );
  for (const { thread_id, tool, since } of open) {
    const longCall = tool && since !== null && longToolCall({ tool, since }, now);
    if (longCall) calls.set(thread_id, longCall);
  }
  return calls;
};

const agentDirectory = async (
  ctx: OwnerContext,
  args: { conversationId: string; threadIds?: string[] },
): Promise<DirectoryResult> => {
  const rows = await directoryCards(ctx, args, DIRECTORY_AGENTS_RECENT, LIVE_ROWS_SQL);
  const devices = rows.some((row) => threadDeviceId(row) !== null)
    ? await devicePresence(ctx)
    : new Map<string, DeviceDestination>();
  const resolvedDeviceIds = new Map<string, string>();
  const resolveDevice = (id: string): string => {
    let resolved = resolvedDeviceIds.get(id);
    if (resolved === undefined) {
      resolved = resolveCurrentDeviceId(ctx.db, id);
      resolvedDeviceIds.set(id, resolved);
    }
    return resolved;
  };
  const agents = rows.map((row): AgentDirectoryAgentRow => {
    const deviceId = threadDeviceId(row);
    const device = deviceId ? devices.get(resolveDevice(deviceId)) : undefined;
    const between = row.status === "running" ? threadIdleWaitOf(row) : undefined;
    const waitingFor = endedWaiting(row) ? resultWaitingFor(row.result_json) : between?.waitingFor;
    const wakers = endedWaiting(row) ? (waitingFor !== undefined ? resultWakers(row.result_json) : undefined) : between?.wakers;
    const status = waitingFor !== undefined ? "waiting" : normalizeAgentDirectoryStatus(row.status);
    const live = isLiveAgentStatus(status);
    return {
      threadId: row.thread_id,
      conversationId: args.conversationId,
      ...(row.parent_thread_id !== null ? { parentThreadId: row.parent_thread_id } : {}),
      description: row.description,
      status,
      where: deviceId ? (device?.label?.trim() || "another computer") : "cloud",
      updatedAt: row.updated_at,
      ...(deviceId && devices.size > 0 && !device?.online
        ? { offline: device?.lastSeenAt !== undefined ? { lastSeenAt: device.lastSeenAt } : {} }
        : {}),
      ...(live && status !== "waiting" && device?.online && device.remoteExecution !== "enabled"
        ? { awaitingConsent: true as const }
        : {}),
      ...(live && row.hold_reason !== null
        ? { pausedBy: "usage-limit" as const }
        : live && claudeSignInGone(device, row)
          ? { pausedBy: "claude-sign-in" as const }
          : {}),
      ...(waitingFor !== undefined ? { waitingFor, ...(wakers ? { wakers } : {}) } : {}),
    };
  });
  const longCalls = openCallsOf(
    ctx.db,
    agents.flatMap((agent) => (isLiveAgentStatus(agent.status) && agent.status !== "waiting" ? [agent.threadId] : [])),
    ctx.now,
  );
  for (const agent of agents) {
    const longCall = longCalls.get(agent.threadId);
    if (longCall) agent.longCall = longCall;
  }
  const sessions = (isSlackConversationId(args.conversationId)
    ? []
    : ctx.db.all<{ conversation_id: string; title: string; updated_at: number; activity: string | null }>(
        `SELECT conversation_id, title, updated_at, activity FROM conversations
          WHERE deleted_at IS NULL AND ${NOT_SLACK_CONVERSATION_SQL}
          ORDER BY updated_at DESC, conversation_id DESC LIMIT ?`,
        DIRECTORY_SESSIONS_RECENT + 1,
      ))
    .filter((row) => row.conversation_id !== args.conversationId)
    .slice(0, DIRECTORY_SESSIONS_RECENT)
    .map(
      (row): AgentDirectorySessionRow => ({
        conversationId: row.conversation_id,
        title: row.title,
        active: row.activity === "running",
        where: "cloud",
        updatedAt: row.updated_at,
      }),
    );
  return { agents, sessions };
};

type MessageArgs = AgentThreadCalls["agentThreads.message"]["args"];
type MessageDelivery = AgentThreadCalls["agentThreads.message"]["result"];

/** What the sending attempt had consumed when it sent a message: its turn, and the inputs it had admitted. */
type SentFrom = { turnId?: string | undefined; consumed?: readonly string[] | undefined };

// Fan-out is cheap per destination, but a feedback loop between two threads
// must not be able to spend a whole coordinator's allowance on one inbox.
const MESSAGE_SENDER = { burst: 240, refillMs: 1_000 };
const MESSAGE_PAIR = { burst: 30, refillMs: 5_000 };
const MESSAGE_SWEEP_MS = 10 * 60_000;

const limitAgentMessages = (ctx: OwnerContext, from: string, to: string): void => {
  const { db, now } = ctx;
  const canonical = (id: string) => isPlacementThreadId(id) ? (placementAliasThreadId(db, id) ?? id) : id;
  const sender = canonical(from);
  const sweepKey = "agentThreads.message.nextSweep";
  if (now >= Number(db.memory?.get(sweepKey) ?? 0)) {
    // Longer than a full refill of either bucket. Also retire old fixed windows.
    db.run(
      "DELETE FROM owner_rate_limits WHERE scope GLOB 'agentThreads.message.*' AND window_start <= ?",
      now - MESSAGE_SWEEP_MS,
    );
    db.memory?.set(sweepKey, now + MESSAGE_SWEEP_MS);
  }
  // Store outstanding tokens and the last refill boundary in SQLite. Retain
  // fractional refill time across sends and owner evictions, not per-thread JS state.
  const buckets = [
    { scope: `agentThreads.message.fanout:${sender}`, ...MESSAGE_SENDER },
    { scope: `agentThreads.message.pair:${JSON.stringify([sender, canonical(to)])}`, ...MESSAGE_PAIR },
  ].map(({ scope, burst, refillMs }) => {
    const row = db.one<{ window_start: number; count: number }>(
      "SELECT window_start, count FROM owner_rate_limits WHERE scope = ?",
      scope,
    );
    const start = row?.window_start ?? now;
    const refilled = Math.max(0, Math.floor((now - start) / refillMs));
    const used = Math.max(0, (row?.count ?? 0) - refilled);
    const boundary = used ? start + refilled * refillMs : now;
    return { scope, boundary, used, retryMs: used >= burst ? boundary + refillMs - now : 0 };
  });
  // Check both before charging either: a blocked pair must not starve other helpers.
  const retryAfterMs = Math.max(...buckets.map((bucket) => bucket.retryMs));
  if (retryAfterMs > 0) {
    const seconds = Math.ceil(retryAfterMs / 1_000);
    throw new RpcError("RATE_LIMITED", `Too many agent messages. Retry in ${seconds} second${seconds === 1 ? "" : "s"}.`, {
      retryAfterMs,
    });
  }
  for (const { scope, boundary, used } of buckets) {
    db.run(
      `INSERT INTO owner_rate_limits (scope, window_start, count) VALUES (?, ?, ?)
       ON CONFLICT (scope) DO UPDATE SET window_start = excluded.window_start, count = excluded.count`,
      scope,
      boundary,
      used + 1,
    );
  }
};

const messageAgent = async (ctx: OwnerContext, args: MessageArgs, sentFrom?: SentFrom): Promise<MessageDelivery> => {
  if (!CONTROL_REQUEST_ID_PATTERN.test(args.messageId)) {
    throw new RpcError("BAD_REQUEST", "That message could not be sent. Try again.");
  }
  const text = args.text.trim();
  if (!text || text.length > AGENT_MESSAGE_MAX_CHARS) {
    throw new RpcError("BAD_REQUEST", `A message must be 1 to ${AGENT_MESSAGE_MAX_CHARS} characters.`);
  }
  if (args.framed && !isFramedAgentMessage(text)) {
    throw new RpcError("BAD_REQUEST", "A framed message must be one whole agent message.");
  }
  const to = senderStella(ctx, args.to.trim(), args.from);
  if (to === args.from.threadId) {
    throw new RpcError("BAD_REQUEST", "That thread_id is the sender's own.");
  }
  if (crossesSlackBoundary(ctx, args.from.threadId, to)) {
    throw new RpcError("NOT_FOUND", "No agent or session has that thread_id.");
  }
  const fingerprint = await sha256Hex(
    JSON.stringify([
      "agent-message/v1",
      to,
      text,
      args.from.threadId,
      args.from.label,
      args.framed === true,
      ...(args.model?.trim() ? [args.model.trim()] : []),
    ]),
  );
  const receipt = ctx.db.one<{ fingerprint: string; result_json: string }>(
    "SELECT fingerprint, result_json FROM agent_message_receipts WHERE message_id = ?",
    args.messageId,
  );
  if (receipt) {
    if (receipt.fingerprint !== fingerprint) {
      throw new RpcError("CONFLICT", "That message id was already used for a different message.");
    }
    return JSON.parse(receipt.result_json) as MessageDelivery;
  }
  await assertGeneration(ctx, args.ownerGeneration);
  limitAgentMessages(ctx, args.from.threadId, to);
  const delivery = messageDelivery(
    await deliverAgentMessage(ctx, {
      ownerGeneration: args.ownerGeneration,
      commandId: args.messageId,
      to,
      text,
      from: args.from,
      ...(args.framed ? { framed: true } : {}),
      ...(args.model?.trim() ? { model: args.model.trim() } : {}),
      kind: "message",
      source: `${ctx.caller ? "client" : "cloud"}:${args.from.threadId}`,
      refuseOffline: true,
    }),
  );
  const sender = senderThread(ctx, args.from);
  const target = isPlacementThreadId(to) ? (placementAliasThreadId(ctx.db, to) ?? to) : to;
  if (sender && isStarterOf(sender, target)) {
    const admitted = sentFrom?.consumed ?? [];
    ackStarter(
      ctx.db,
      sender.thread_id,
      sentFrom?.turnId
        ? turnCredit(ctx.db, sender.thread_id, sentFrom.turnId, admitted)
        : attemptStartCredit(ctx.db, sender.thread_id, sender.attempt_generation, admitted),
    );
  }
  ctx.db.run(
    "DELETE FROM agent_message_receipts WHERE created_at < ?",
    ctx.now - AGENT_MESSAGE_RECEIPT_TTL_MS,
  );
  ctx.db.run(
    `INSERT INTO agent_message_receipts (message_id, fingerprint, result_json, created_at)
     VALUES (?, ?, ?, ?) ON CONFLICT (message_id) DO NOTHING`,
    args.messageId,
    fingerprint,
    JSON.stringify(delivery),
    ctx.now,
  );
  return delivery;
};

const messageDelivery = (result: AgentControlResult): MessageDelivery => agentMessageDelivery(result);

const chatMessage = async (ctx: OwnerContext, raw: unknown): Promise<AgentControlResult> => {
  const args = object({
    ownerGeneration: generation,
    conversationId: id(256),
    messageId: id(),
    threadId: id(256),
    text: string({ max: AGENT_MESSAGE_MAX_CHARS * 2 }),
  })(raw);
  if (!CONTROL_REQUEST_ID_PATTERN.test(args.messageId)) {
    throw new RpcError("BAD_REQUEST", "That message could not be sent. Try again.");
  }
  const prior = readCommand(ctx.db, args.messageId);
  if (prior?.result_json && prior.state !== "failed") return JSON.parse(prior.result_json) as AgentControlResult;
  const text = args.text.trim();
  if (!text || text.length > AGENT_MESSAGE_MAX_CHARS) {
    throw new RpcError("BAD_REQUEST", `A message must be 1 to ${AGENT_MESSAGE_MAX_CHARS} characters.`);
  }
  const thread = readConversationThread(ctx.db, args.conversationId, args.threadId);
  if (
    !thread ||
    (thread.conversation_id !== args.conversationId && thread.origin_conversation_id !== args.conversationId)
  ) {
    throw new RpcError("NOT_FOUND", `No agent ${args.threadId} here.`, { reason: "message_target_not_found" });
  }
  await assertGeneration(ctx, args.ownerGeneration);
  limitAgentMessages(ctx, args.conversationId, thread.thread_id);
  return await deliverAgentMessage(ctx, {
    ownerGeneration: args.ownerGeneration,
    commandId: args.messageId,
    to: thread.thread_id,
    text,
    framed: true,
    from: { threadId: args.conversationId, label: "Stella" },
    kind: "message",
    source: `cloud:${args.conversationId}`,
  });
};

const conversationOfThread = (ctx: OwnerContext, threadId: string): string | null => {
  const direct = ctx.db.one<{ conversation_id: string }>(
    "SELECT conversation_id FROM conversations WHERE conversation_id = ?",
    threadId,
  );
  if (direct) return direct.conversation_id;
  const id = isPlacementThreadId(threadId) ? (placementAliasThreadId(ctx.db, threadId) ?? threadId) : threadId;
  return readThread(ctx.db, id)?.conversation_id ?? null;
};

const crossesSlackBoundary = (ctx: OwnerContext, from: string, to: string): boolean => {
  const fromConversation = conversationOfThread(ctx, from) ?? from;
  const toConversation = conversationOfThread(ctx, to) ?? to;
  if (isSlackConversationId(fromConversation) || isSlackConversationId(toConversation)) {
    return fromConversation !== toConversation;
  }
  return false;
};

const sentByStarter = (thread: ThreadRow, from: Pick<AgentMessageSender, "threadId">): boolean =>
  isStarterInput(
    { parentThreadId: thread.parent_thread_id, conversationIds: [thread.conversation_id, thread.origin_conversation_id] },
    from.threadId,
  );

const senderStella = (
  ctx: OwnerContext,
  to: string,
  from: AgentMessageSender,
  callerConversationId?: string,
): string => {
  if (to.toLowerCase() !== STELLA_MESSAGE_TARGET) return to;
  const sender = isPlacementThreadId(from.threadId)
    ? (placementAliasThreadId(ctx.db, from.threadId, callerConversationId) ?? from.threadId)
    : from.threadId;
  const conversationId =
    readThread(ctx.db, sender)?.conversation_id ??
    (callerConversationId !== from.threadId ? callerConversationId : undefined);
  if (!conversationId) {
    throw new RpcError(
      "BAD_REQUEST",
      `"${STELLA_MESSAGE_TARGET}" reaches the Stella an agent works for; from Stella, message an agent by its thread_id.`,
    );
  }
  return conversationId;
};

const RESUME_TEXT = "Continue where you left off.";

const senderThread = (ctx: OwnerContext, from: Pick<AgentMessageSender, "threadId">): ThreadRow | null =>
  readThread(ctx.db, isPlacementThreadId(from.threadId) ? (placementAliasThreadId(ctx.db, from.threadId) ?? from.threadId) : from.threadId);

const isStarterOf = (thread: ThreadRow, to: string): boolean =>
  thread.parent_thread_id
    ? to === thread.parent_thread_id
    : to === thread.conversation_id || (thread.origin_conversation_id !== null && to === thread.origin_conversation_id);

type TaskMessageArgs = {
  ownerGeneration: string;
  threadId: string;
  messageId: string;
  to: string;
  text?: string | undefined;
  done?: boolean | undefined;
  turnId?: string | undefined;
  consumed?: string[] | undefined;
};

const taskMessage = async (ctx: OwnerContext, args: TaskMessageArgs): Promise<AgentTaskMessageResult> => {
  const sender = readThread(ctx.db, args.threadId);
  if (!sender || (sender.owner_generation !== null && sender.owner_generation !== args.ownerGeneration)) {
    throw new RpcError("NOT_FOUND", "This agent is not recorded, so its message could not be sent.");
  }
  const from: AgentMessageSender = { threadId: sender.thread_id, label: sender.description.trim() || "An agent" };
  const requested = senderStella(ctx, args.to.trim(), from);
  const to = isPlacementThreadId(requested) ? (placementAliasThreadId(ctx.db, requested) ?? requested) : requested;
  const starter = isStarterOf(sender, to);
  if (args.done) {
    if (!starter) throw new RpcError("BAD_REQUEST", doneNotToStarterText(sender.parent_thread_id ?? undefined));
    const helpers = liveDescendants(ctx.db, sender.thread_id);
    if (helpers.length > 0) {
      throw new RpcError(
        "BAD_REQUEST",
        doneWhileHelpersWorkText(
          helpers.map((helperId) => {
            const description = readThread(ctx.db, helperId)?.description.trim();
            return description ? `"${description.slice(0, 120)}" (thread_id: ${helperId})` : helperId;
          }),
        ),
      );
    }
    return { text: DONE_ACCEPTED_TEXT, starter: true };
  }
  const text = args.text?.trim() ?? "";
  if (!text) throw new RpcError("BAD_REQUEST", "message is required.");
  const delivery = await messageAgent(
    ctx,
    {
      ownerGeneration: args.ownerGeneration,
      messageId: args.messageId,
      to: args.to.trim(),
      text,
      from,
    },
    { turnId: args.turnId, consumed: args.consumed },
  );
  const toStella = conversationOfThread(ctx, delivery.threadId) === delivery.threadId;
  const how =
    delivery.outcome === "queued"
      ? toStella
        ? "Stella reads it as her next turn."
        : "It reaches them the way reports do, even while their computer is off."
      : delivery.outcome === "steered"
        ? "It is working and reads it before its next step."
        : delivery.outcome === "resumed"
          ? "It was idle, so this started its next run."
          : "It is held until it can take it.";
  return { text: [`Delivered to ${toStella ? "Stella" : delivery.threadId}. ${how}`, delivery.note].filter(Boolean).join(" "), starter };
};

const MESSAGED_PEERS_MAX = 16;

const messagedPeers = (db: OwnerDbReader, threadId: string): string[] =>
  db
    .all<{ thread_id: string }>(
      `SELECT thread_id FROM agent_commands
        WHERE kind = 'message' AND source IN (?, ?)
        GROUP BY thread_id ORDER BY MAX(created_at) DESC LIMIT ?`,
      `cloud:${threadId}`,
      `client:${threadId}`,
      MESSAGED_PEERS_MAX,
    )
    .map((row) => row.thread_id);

type TaskWakersArgs = { ownerGeneration: string; threadId: string; teammates?: string[] | undefined; turnId?: string | undefined };

const taskWakers = (ctx: OwnerContext, args: TaskWakersArgs): AgentTaskWakersResult => {
  const thread = readThread(ctx.db, args.threadId);
  if (!thread || (thread.owner_generation !== null && thread.owner_generation !== args.ownerGeneration)) return { wakers: [] };
  const label = (row: ThreadRow) => row.description || row.thread_id;
  const since = args.turnId
    ? ctx.db.one<{ created_at: number }>("SELECT created_at FROM agent_turns WHERE turn_id = ? AND thread_id = ?", args.turnId, thread.thread_id)
        ?.created_at
    : undefined;
  let startedWork = false;
  const wakers: string[] = [];
  const working = new Set(liveDescendants(ctx.db, thread.thread_id));
  const children = ctx.db.all<ThreadRow>("SELECT * FROM agent_threads WHERE parent_thread_id = ? LIMIT 32", thread.thread_id);
  for (const id of working) if (!children.some((child) => child.thread_id === id)) {
    const row = readThread(ctx.db, id);
    if (row) children.push(row);
  }
  for (const helper of children) {
    const wait = waitOf(helper);
    const before = wakers.length;
    if (wait) {
      if (helperWait(wait).live) wakers.push(helperWaker(label(helper), wait.waitingFor ?? "something of its own"));
    } else if (working.has(helper.thread_id)) wakers.push(helperWaker(label(helper)));
    if (wakers.length > before && since !== undefined && helper.parent_thread_id === thread.thread_id && helper.created_at >= since) {
      startedWork = true;
    }
  }
  const peers = new Set<string>();
  for (const requested of [...(args.teammates ?? []), ...messagedPeers(ctx.db, thread.thread_id)]) {
    peers.add(isPlacementThreadId(requested) ? (placementAliasThreadId(ctx.db, requested) ?? requested) : requested);
  }
  for (const id of peers) {
    if (id === thread.thread_id || id === thread.parent_thread_id || children.some((child) => child.thread_id === id)) continue;
    const peer = readThread(ctx.db, id);
    if (peer && conversationOfThread(ctx, id) !== id && peerCanWakeRow(peer)) wakers.push(teammateWaker(label(peer), peer.thread_id));
  }
  for (const schedule of ctx.db.all<{ description: string; next_run_at: number; created_at: number }>(
    `SELECT description, next_run_at, created_at FROM schedules
      WHERE target_thread_id = ? AND status = 'active' AND kind IN ('task', 'watch') ORDER BY next_run_at LIMIT 8`,
    thread.thread_id,
  )) {
    wakers.push(scheduleWaker(schedule.description, schedule.next_run_at));
    if (since !== undefined && schedule.created_at >= since) startedWork = true;
  }
  const owedHelpers = children.some(
    (helper) => helper.parent_thread_id === thread.thread_id && (helper.status === "completed" || helper.status === "running") && waitOnStarter(helper) !== undefined,
  );
  return {
    wakers: wakers.slice(0, WAKERS_MAX),
    ...(startedWork ? { startedWork: true } : {}),
    ...(owedHelpers ? { owedHelpers: true } : {}),
    ...(owesStarter(ctx.db, thread.thread_id) ? { owesStarter: true } : {}),
  };
};

const notSwitchable = (what: string): RpcError =>
  new RpcError("BAD_REQUEST", `model switches an agent you started; ${what} keeps its own. Nothing was sent.`, {
    reason: "model_switch_not_starter",
  });

const MODEL_SWITCH_CANCEL_REASON = "Switched to another model.";

const switchAgentModel = async (
  ctx: OwnerContext,
  args: { ownerGeneration: string; commandId: string; model: string; thread: ThreadRow; text: string; source: string; from: AgentMessageSender },
): Promise<AgentControlResult> => {
  const { thread, model } = args;
  const fingerprint = await sha256Hex(JSON.stringify(["agent-model-switch/v1", thread.thread_id, model, args.text]));
  const replay = replayAttempt(ctx.db, args.commandId, fingerprint, args.ownerGeneration);
  if (replay) return { threadId: thread.thread_id, command: "message", outcome: "resumed" };
  const executor = threadExecutor(thread);
  if (executor.kind === "cloud" || executor.kind === "harness") {
    throw new RpcError(
      "CONFLICT",
      `${thread.thread_id} runs in Stella's cloud, where a task keeps the model it started on. Nothing was sent. Message it without model, or start a new task on that model.`,
      { reason: "model_switch_in_cloud" },
    );
  }
  if (executor.kind === "local" || !executor.deviceId) {
    throw new RpcError(
      "CONFLICT",
      `${thread.thread_id} runs inside Stella on the computer that started it, so only that Stella can switch its model. Nothing was sent.`,
      { reason: "thread_local_to_device" },
    );
  }
  const deviceId = resolveCurrentDeviceId(ctx.db, executor.deviceId);
  const device = (await settledDestinations(ctx, deviceId)).find((candidate) => candidate.deviceId === deviceId);
  const name = device?.label?.trim() || "its computer";
  if (!device) throw new RpcError("NOT_FOUND", `${thread.thread_id}'s computer is no longer connected. Nothing was sent.`);
  if (!device.online) throw offlineRefusal(device, "Nothing was sent or queued.");
  if (!device.availability?.capabilities.includes("agent-model-switch")) {
    throw new RpcError("CONFLICT", `${name} needs a Stella update before a task there can switch models. Nothing was sent.`, {
      reason: "model_switch_unsupported",
    });
  }
  const unfit = deviceModelRefusal(device, model);
  if (unfit) throw new RpcError("CONFLICT", `${unfit} Nothing was sent.`, { reason: "model_unavailable" });
  if (hostedAttemptRunning(ctx.db, thread)) {
    throw new RpcError(
      "CONFLICT",
      `${thread.thread_id} is in the middle of a step ${name} runs itself, so its model can't switch yet. Nothing was sent. Message it with model once that step ends.`,
      { reason: "model_switch_hosted" },
    );
  }
  const current = readThread(ctx.db, thread.thread_id);
  if (!current || current.attempt_generation !== thread.attempt_generation || current.status !== thread.status) {
    throw threadChanged(thread.thread_id);
  }
  if (stopPending(ctx.db, thread.thread_id, args.commandId)) {
    throw new RpcError("CONFLICT", `${thread.thread_id} is being stopped. Nothing was sent.`, { reason: "thread_stopping" });
  }
  const running = ACTIVE_STATUSES.has(thread.status)
    ? ctx.db.one<TurnRow>(
        `SELECT * FROM agent_turns WHERE thread_id = ? AND attempt_generation = ?
           AND status IN ('running', 'waiting_for_user') ORDER BY created_at DESC LIMIT 1`,
        thread.thread_id,
        thread.attempt_generation,
      )
    : null;
  if (running) {
    ctx.jobs.cancel(`dispatch:${running.turn_id}`);
    ctx.db.run("DELETE FROM agent_dispatch_prompts WHERE turn_id = ?", running.turn_id);
    recordAgentChange(
      ctx.db,
      {
        threadId: thread.thread_id,
        turnId: running.turn_id,
        kind: endedKind,
        outcome: "canceled",
        source: `owner:model-switch:${args.commandId}`,
        detail: { switchedTo: model },
        now: ctx.now,
      },
      () =>
        ctx.db.run(
          "UPDATE agent_turns SET status = 'canceled', updated_at = ? WHERE turn_id = ? AND status IN ('running', 'waiting_for_user')",
          ctx.now,
          running.turn_id,
        ),
    );
    if (running.dispatch_id) {
      ctx.jobs.schedule(
        MOVED_TURN_CANCEL_JOB,
        ctx.now,
        { turnId: running.turn_id, cancelRequestId: args.commandId, reason: MODEL_SWITCH_CANCEL_REASON },
        { id: `moved-cancel:${running.turn_id}` },
      );
    }
  }
  supersedeHeldStops(ctx, thread.thread_id, args.commandId);
  ctx.db.run("UPDATE agent_threads SET requested_model = ? WHERE thread_id = ?", model, thread.thread_id);
  beginNextAttempt(ctx, readThread(ctx.db, thread.thread_id)!, {
    clientMsgId: args.commandId,
    fingerprint,
    prompt: args.text,
    source: args.source,
    detail: { messageId: args.commandId, from: args.from.threadId, model: { to: model, ...(thread.requested_model ? { from: thread.requested_model } : {}) } },
    sql: `UPDATE agent_threads SET attempt_generation = ?, status = 'running', result_json = NULL, error_message = NULL,
            origin_delivery_ack_at = NULL, updated_at = ? WHERE thread_id = ?`,
  });
  let rerouted = 0;
  for (const pending of ctx.db.all<{ command_id: string }>(
    "SELECT command_id FROM agent_commands WHERE thread_id = ? AND state = 'pending' AND kind IN ('message', 'resume') ORDER BY created_at ASC",
    thread.thread_id,
  )) {
    ctx.jobs.schedule(COMMAND_JOB, ctx.now + rerouted, { messageId: pending.command_id }, { id: commandJobId(pending.command_id) });
    rerouted += 1;
  }
  console.log(JSON.stringify({ event: "agent_thread_model_switched", threadId: thread.thread_id, to: model, interrupted: running !== null }));
  return { threadId: thread.thread_id, command: "message", outcome: running ? "steered" : "resumed" };
};

const deliverAgentMessage = async (
  ctx: OwnerContext,
  args: {
    ownerGeneration: string;
    commandId: string;
    to: string;
    text: string;
    from: AgentMessageSender;
    framed?: boolean;
    model?: string;
    /** The model a computer's own agent switches to as it takes this in. */
    switchesTo?: string;
    kind: "message" | "resume";
    source: string;
    refuseOffline?: true;
  },
): Promise<AgentControlResult> => {
  const framed = (starter?: boolean) =>
    args.framed ? args.text : formatAgentMessage(args.from, args.text, starter ? { starter } : undefined);
  const to = isPlacementThreadId(args.to) ? (placementAliasThreadId(ctx.db, args.to) ?? args.to) : args.to;
  const conversation = ctx.db.one<{ conversation_id: string }>(
    "SELECT conversation_id FROM conversations WHERE conversation_id = ? AND deleted_at IS NULL",
    to,
  );
  if (conversation && args.model) throw notSwitchable("a Stella session");
  if (conversation) {
    queueStellaNote(ctx, {
      noteId: `msg:${(await sha256Hex(args.commandId)).slice(0, 48)}`,
      conversationId: to,
      ownerGeneration: args.ownerGeneration,
      fromThreadId: args.from.threadId,
      text: framed(),
    });
    return { threadId: to, command: args.kind, outcome: "queued" };
  }
  const thread = readThread(ctx.db, to);
  if (
    !thread ||
    (thread.owner_generation !== null && thread.owner_generation !== args.ownerGeneration)
  ) {
    throw new RpcError(
      "NOT_FOUND",
      `No agent or Stella session has the thread_id ${to}. history.threads() lists who you can reach.`,
      { reason: "message_target_not_found" },
    );
  }
  if (args.model) {
    if (!sentByStarter(thread, args.from)) throw notSwitchable("an agent you didn't start");
    // Noted before it is routed, so the routing that delivers it stamps it consumed.
    noteStarterInput(ctx.db, thread.thread_id, args.commandId, ctx.now);
    try {
      return await switchAgentModel(ctx, { ...args, model: args.model, thread, text: framed(true) });
    } catch (error) {
      forgetStarterInput(ctx.db, args.commandId);
      throw error;
    }
  }
  if (args.kind === "message" && senderThread(ctx, args.from)?.parent_thread_id === thread.thread_id) {
    queueAgentNote(ctx, {
      noteId: `msg:${(await sha256Hex(args.commandId)).slice(0, 48)}`,
      parentThreadId: thread.thread_id,
      conversationId: thread.conversation_id,
      ownerGeneration: args.ownerGeneration,
      fromThreadId: senderThread(ctx, args.from)!.thread_id,
      text: framed(),
    });
    return { threadId: thread.thread_id, command: args.kind, outcome: "queued" };
  }
  const fromStarter = sentByStarter(thread, args.from);
  // Noted before it is routed, so the routing that delivers it (or the turn it starts) stamps it consumed.
  if (args.kind === "message" && fromStarter) noteStarterInput(ctx.db, thread.thread_id, args.commandId, ctx.now);
  const controlled = (
    await controlAgent(ctx, {
      commandId: args.commandId,
      kind: args.kind,
      thread,
      ownerGeneration: args.ownerGeneration,
      text: framed(fromStarter),
      source: args.source,
      detail: { from: args.from.threadId },
      next: { clientMsgId: args.commandId, fingerprint: "agent-message", ...(args.switchesTo ? { model: args.switchesTo } : {}) },
      ...(args.refuseOffline ? { refuseOffline: true as const } : {}),
    }).catch((error: unknown) => {
      if (args.kind === "message" && fromStarter) forgetStarterInput(ctx.db, args.commandId);
      throw error;
    })
  ).result;
  return controlled;
};

export const scheduleTargetThread = (db: OwnerDbReader, threadId: string): ThreadRow | null => {
  const id = isPlacementThreadId(threadId) ? (placementAliasThreadId(db, threadId) ?? threadId) : threadId;
  return readThread(db, id);
};

const runsInCloud = (thread: ThreadRow): boolean => {
  const { kind } = threadExecutor(thread);
  return kind === "cloud" || kind === "harness";
};

export const scheduledModelRefusal = (
  db: OwnerDbReader,
  args: { threadId: string; model: string; createdBy: string | null },
): string | null => {
  const thread = scheduleTargetThread(db, args.threadId);
  if (!thread || thread.requested_model === args.model) return null;
  if (args.createdBy && args.createdBy !== thread.thread_id && !sentByStarter(thread, { threadId: args.createdBy })) {
    return `model switches an agent you started, or your own thread; ${thread.thread_id} keeps its own. Leave model out.`;
  }
  return runsInCloud(thread)
    ? `${thread.thread_id} runs in Stella's cloud, where a task keeps the model it started on. Leave model out, or use deliverTo 'agent' to start a new agent on that model each time.`
    : null;
};

export const deliverScheduledMessage = async (
  ctx: OwnerContext,
  args: { scheduleId: string; name: string; fireId: string; ownerGeneration: string; threadId: string; text: string; model?: string },
): Promise<AgentControlResult> => {
  const message = {
    ownerGeneration: args.ownerGeneration,
    commandId: `schedule:${args.fireId}`,
    text: args.text,
    from: { threadId: args.scheduleId, label: `schedule "${args.name}"` },
    source: `schedule:${args.scheduleId}`,
  };
  const send = async (switchesTo?: string) =>
    await deliverAgentMessage(ctx, { ...message, to: args.threadId, framed: true, kind: "message", ...(switchesTo ? { switchesTo } : {}) });
  const { model } = args;
  const thread = scheduleTargetThread(ctx.db, args.threadId);
  if (!model || !thread || (thread.owner_generation !== null && thread.owner_generation !== args.ownerGeneration)) return await send();
  const executor = threadExecutor(thread);
  if (executor.kind !== "local" && thread.requested_model === model) return await send();
  if (runsInCloud(thread) || ACTIVE_STATUSES.has(thread.status) && executor.kind === "dispatch") {
    return await switchAgentModel(ctx, { ...message, model, thread });
  }
  const deviceId = executorDevice(ctx, executor);
  const device = (await ctx.host.deviceDestinations()).find((candidate) => candidate.deviceId === deviceId);
  const unfit = deviceModelRefusal(device, model);
  if (unfit) throw new RpcError("CONFLICT", unfit, { reason: "model_unavailable" });
  if (executor.kind === "local") return await send(model);
  ctx.db.run("UPDATE agent_threads SET requested_model = ? WHERE thread_id = ?", model, thread.thread_id);
  return await send();
};

/**
 * A task that finished (sent its done report), failed or was stopped is not reopened by work it left behind: a background
 * command ending, or a notice that a restart stopped it. NOT_FOUND tells the sandbox to settle that work as told.
 */
const endedForBackgroundWake = (thread: ThreadRow): boolean =>
  thread.status === "failed" ||
  thread.status === "canceled" ||
  thread.status === "paused" ||
  (thread.status === "completed" && resultWaitingFor(thread.result_json) === undefined && resultReportedDone(thread.result_json));

export const deliverBackgroundWake = async (
  ctx: OwnerContext,
  args: { ownerGeneration: string; threadId: string; eventId: string; text: string },
): Promise<AgentControlResult> => {
  const to = isPlacementThreadId(args.threadId) ? (placementAliasThreadId(ctx.db, args.threadId) ?? args.threadId) : args.threadId;
  const thread = readThread(ctx.db, to);
  if (thread && endedForBackgroundWake(thread)) {
    throw new RpcError("NOT_FOUND", `${to} has ended (${thread.status}), so its background work no longer wakes it.`, {
      reason: "background_wake_task_ended",
    });
  }
  return await deliverAgentMessage(ctx, {
    ownerGeneration: args.ownerGeneration,
    commandId: args.eventId,
    to: args.threadId,
    text: args.text,
    framed: true,
    from: { threadId: `background:${args.threadId}`, label: "your background work" },
    kind: "message",
    source: `background-exit:${args.threadId}`,
  });
};

export const deliverWorkspaceSaveNotice = async (
  ctx: OwnerContext,
  args: { ownerGeneration: string; threadId: string; conversationId?: string; eventId: string; text: string },
): Promise<AgentControlResult> => {
  const conversation =
    args.conversationId !== undefined &&
    ctx.db.one<{ conversation_id: string }>(
      "SELECT conversation_id FROM conversations WHERE conversation_id = ? AND deleted_at IS NULL",
      args.conversationId,
    );
  return await deliverAgentMessage(ctx, {
    ownerGeneration: args.ownerGeneration,
    commandId: args.eventId,
    to: conversation ? args.conversationId! : args.threadId,
    text: args.text,
    framed: true,
    from: { threadId: `workspace:${args.threadId}`, label: "the task's cloud workspace" },
    kind: "message",
    source: `workspace-save:${args.threadId}`,
  });
};

export const deliverLateAskAnswer = async (
  ctx: OwnerContext,
  args: { askId: string; ownerGeneration: string; threadId: string; text: string },
): Promise<AgentControlResult> =>
  await deliverAgentMessage(ctx, {
    ownerGeneration: args.ownerGeneration,
    commandId: `ask-late:${args.askId}`,
    to: args.threadId,
    text: args.text,
    framed: true,
    from: { threadId: `ask:${args.askId}`, label: "the user" },
    kind: "message",
    source: `ask:${args.askId}`,
  });

type ControlKind = AgentControlCommand["kind"];

type CommandRow = {
  command_id: string;
  thread_id: string;
  kind: ControlKind;
  executor: AgentControlExecutor;
  device_id: string | null;
  owner_generation: string;
  text: string;
  next_json: string | null;
  source: string;
  state: "pending" | "offered" | "delivered" | "failed" | "dropped" | "superseded";
  outcome: string | null;
  offered_attempt: number | null;
  result_json: string | null;
  attempts: number;
  created_at: number;
  updated_at: number;
  delivered_at: number | null;
};

type NextAttempt = { clientMsgId: string; fingerprint: string; model?: string };

type ControlInput = {
  commandId: string;
  kind: ControlKind;
  thread: ThreadRow;
  ownerGeneration: string;
  text: string;
  source: string;
  detail?: Record<string, unknown>;
  next?: NextAttempt;
  refuseOffline?: true;
  stopFollows?: number;
};

type CommandHold = "unreachable" | "timeout" | "between_runs" | "stopped";

type Routed =
  | {
      outcome: AgentControlOutcome;
      note?: string;
      waitingForDevice?: true;
      offeredAttempt?: number;
      offeredBefore?: number;
      below?: StopBelow;
    }
  | { hold: CommandHold };

type StopBelow = Pick<AgentControlResult, "descendants" | "missed">;

const receiptBelow = (receipt: AgentStopDeviceReceipt | undefined, here: string): StopBelow | undefined => {
  if (!receipt) return undefined;
  const descendants = receipt.descendants.map((below) => ({ threadId: below.threadId, outcome: below.outcome, where: below.where ?? here }));
  return {
    ...(descendants.length ? { descendants } : {}),
    ...(receipt.missed.length ? { missed: receipt.missed } : {}),
  };
};

const controlAgent = async (
  ctx: OwnerContext,
  input: ControlInput,
): Promise<{ result: AgentControlResult; waitingForDevice: boolean }> => {
  const prior = readCommand(ctx.db, input.commandId);
  if (prior?.result_json && prior.state !== "failed") {
    return { result: JSON.parse(prior.result_json) as AgentControlResult, waitingForDevice: false };
  }
  if (prior?.state === "delivered") {
    return {
      result: { threadId: prior.thread_id, command: prior.kind, outcome: (prior.outcome as AgentControlOutcome | null) ?? "steered" },
      waitingForDevice: false,
    };
  }
  const executor = threadExecutor(input.thread);
  const deviceId = executorDevice(ctx, executor);
  if (input.refuseOffline && input.kind !== "stop" && deviceId) {
    await assertDeviceOnline(ctx, deviceId, "Nothing was sent or queued.");
  }
  if (prior) {
    ctx.db.run(
      "UPDATE agent_commands SET state = 'pending', attempts = attempts + 1, updated_at = ? WHERE command_id = ?",
      ctx.now,
      input.commandId,
    );
  } else {
    recordCommand(ctx, input, executor.kind, deviceId);
  }
  if (input.kind === "stop") {
    recordStopRequested(ctx, input.thread, `stop_requested:${input.commandId}`, input.source, {
      controlRequestId: input.commandId,
      executor: executor.kind,
      ...(deviceId ? { deviceId } : {}),
    });
  } else if (inputSender(input) !== "other") {
    supersedeHeldStops(ctx, input.thread.thread_id, input.commandId);
  }
  let routed: Routed;
  try {
    routed = (await coveredScheduleFire(ctx, input, deviceId)) ?? (await routeCommand(ctx, input, executor, deviceId));
  } catch (error) {
    const standing = readCommand(ctx.db, input.commandId);
    if (standing?.state === "delivered") {
      routed = { outcome: (standing.outcome as AgentControlOutcome | null) ?? "steered" };
    } else if (
      standing?.state === "pending" &&
      (outboxRetries(ctx.db, input.commandId, deviceId) ||
        (executor.kind === "cloud" &&
          (RETRY_REASONS.has(errorReason(error)) || (error instanceof RpcError && error.code === "UNAVAILABLE"))))
    ) {
      routed = { hold: "between_runs" };
    } else {
      failRouting(ctx, input, executor.kind, deviceId, prior, error);
      throw error;
    }
  }
  return await finishRouting(ctx, input, executor, deviceId, prior, routed);
};

const outboxRetries = (db: OwnerDbReader, commandId: string, deviceId: string | null): boolean =>
  db.one<{ id: string }>("SELECT id FROM owner_jobs WHERE id = ?", commandJobId(commandId)) !== null ||
  (deviceId !== null && deviceWaitScheduled(db, deviceId));

const failRouting = (
  ctx: OwnerContext,
  input: ControlInput,
  executorKind: AgentControlExecutor,
  deviceId: string | null,
  prior: CommandRow | null,
  error: unknown,
): void => {
  settleCommand(ctx, input.commandId, "failed", errorReason(error));
  logCommand(ctx, input.thread.thread_id, "command_routed", `command_routed:${input.commandId}:${prior ? prior.attempts + 1 : 0}`, input.source, {
    commandId: input.commandId,
    command: input.kind,
    executor: executorKind,
    ...(deviceId ? { deviceId } : {}),
    outcome: "failed",
    reason: errorReason(error),
  });
};

const finishRouting = async (
  ctx: OwnerContext,
  input: ControlInput,
  executor: ReturnType<typeof threadExecutor>,
  deviceId: string | null,
  prior: CommandRow | null,
  routed: Routed,
): Promise<{ result: AgentControlResult; waitingForDevice: boolean }> => {
  if (input.kind === "stop" && !stopSuperseded(ctx.db, input.commandId)) {
    holdInputsForStop(ctx, input.thread.thread_id, input.commandId);
    // A stop settles what the agent was asked before it, and nothing sent after it.
    ackNotedStarter(ctx.db, input.thread.thread_id);
  }
  const result = await commandResult(ctx, input, executor, deviceId, routed);
  if ("hold" in routed) {
    holdCommand(ctx, input, deviceId, routed.hold);
  }
  ctx.db.run(
    "UPDATE agent_commands SET result_json = ?, updated_at = ? WHERE command_id = ?",
    JSON.stringify(result),
    ctx.now,
    input.commandId,
  );
  if ("hold" in routed) {
    ctx.db.run(
      `UPDATE agent_commands SET state = 'pending', outcome = ?, offered_attempt = NULL
        WHERE command_id = ? AND state = 'pending'`,
      routed.hold === "stopped" ? HELD_WHILE_STOPPED : result.outcome,
      input.commandId,
    );
  } else if (routed.offeredAttempt !== undefined) {
    settleOffer(ctx, input.commandId, result.outcome, routed.offeredAttempt, routed.offeredBefore);
  } else {
    ctx.db.run(
      `UPDATE agent_commands SET state = 'delivered', outcome = ?, offered_attempt = NULL, delivered_at = ?
        WHERE command_id = ? AND state IN ('pending', 'offered')`,
      result.outcome,
      ctx.now,
      input.commandId,
    );
  }
  commandSettled(ctx, input.commandId);
  logCommand(ctx, input.thread.thread_id, "command_routed", `command_routed:${input.commandId}:${prior ? prior.attempts + 1 : 0}`, input.source, {
    commandId: input.commandId,
    command: input.kind,
    executor: executor.kind,
    ...(deviceId ? { deviceId } : {}),
    outcome: result.outcome,
    ...("hold" in routed ? { held: routed.hold } : {}),
  });
  return {
    result,
    waitingForDevice: !("hold" in routed) && routed.waitingForDevice === true,
  };
};

export const deliverReportToAgent = async (
  ctx: OwnerContext,
  args: { reportId: string; parentThreadId: string; ownerGeneration: string; text: string; fromThreadId: string },
): Promise<void> => {
  const thread = readThread(ctx.db, args.parentThreadId);
  if (!thread) throw new RpcError("NOT_FOUND", `No agent has the thread_id ${args.parentThreadId}.`);
  await controlAgent(ctx, {
    commandId: args.reportId,
    kind: "message",
    thread,
    ownerGeneration: args.ownerGeneration,
    text: args.text,
    source: REPORT_OUTBOX_SOURCE,
    detail: { from: args.fromThreadId, reportId: args.reportId },
    next: { clientMsgId: agentReportReceipt(args.reportId), fingerprint: "agent-report" },
  });
};

const readCommand = (db: OwnerDbReader, commandId: string): CommandRow | null =>
  db.one<CommandRow>("SELECT * FROM agent_commands WHERE command_id = ?", commandId);

export const reportCommandState = (
  db: OwnerDbReader,
  commandId: string,
): { state: CommandRow["state"]; outcome: string | null } | null => {
  const row = readCommand(db, commandId);
  return row && row.source === REPORT_OUTBOX_SOURCE ? { state: row.state, outcome: row.outcome } : null;
};

const commandSettled = (ctx: OwnerContext, commandId: string): void => {
  if (readCommand(ctx.db, commandId)?.state === "delivered") markStarterConsumed(ctx.db, commandId, null);
  const command = reportCommandState(ctx.db, commandId);
  if (command) reportCommandSettled(ctx, commandId, command);
};

/**
 * Records, before a steer leaves, that the message is offered to this attempt. The write lands before the steer does
 * (a Durable Object holds outgoing requests until its writes are stored), so the attempt's end always finds the offer
 * (reofferUnadmitted) even when the steer's reply comes back after it.
 */
const offerBeforeSteer = (ctx: OwnerContext, commandId: string, attemptGeneration: number): void => {
  ctx.db.run(
    `UPDATE agent_commands SET state = 'offered', offered_attempt = ?, updated_at = ?
      WHERE command_id = ? AND state = 'pending'`,
    attemptGeneration,
    ctx.now,
    commandId,
  );
};

const withdrawOffer = (ctx: OwnerContext, commandId: string, attemptGeneration: number): void => {
  ctx.db.run(
    `UPDATE agent_commands SET state = 'pending', offered_attempt = NULL, updated_at = ?
      WHERE command_id = ? AND state = 'offered' AND offered_attempt = ?`,
    ctx.now,
    commandId,
    attemptGeneration,
  );
};

const settleOffer = (
  ctx: OwnerContext,
  commandId: string,
  outcome: AgentControlOutcome,
  attemptGeneration: number,
  offeredBefore: number | undefined,
): void => {
  ctx.db.run(
    `UPDATE agent_commands SET outcome = ?, offered_attempt = ?, updated_at = ?
      WHERE command_id = ? AND state = 'offered' AND offered_attempt IS ?`,
    outcome,
    attemptGeneration,
    ctx.now,
    commandId,
    offeredBefore ?? attemptGeneration,
  );
  const row = readCommand(ctx.db, commandId);
  if (row?.state === "offered" && row.offered_attempt !== null && row.offered_attempt !== (offeredBefore ?? attemptGeneration)) {
    const thread = readThread(ctx.db, row.thread_id);
    if (!thread || !ACTIVE_STATUSES.has(thread.status) || thread.attempt_generation > row.offered_attempt) {
      ctx.db.run(
        `UPDATE agent_commands SET state = 'pending', outcome = NULL, offered_attempt = NULL, updated_at = ?
          WHERE command_id = ? AND state = 'offered'`,
        ctx.now,
        commandId,
      );
      ctx.jobs.schedule(COMMAND_JOB, ctx.now, { messageId: commandId }, { id: commandJobId(commandId) });
    }
  }
};

const admitCommands = (ctx: OwnerContext, raw: unknown): { admitted: number } => {
  const args = object({
    threadId: id(),
    attemptGeneration: number({ int: true, min: 1 }),
    messageIds: array(string({ min: 1, max: 256 }), { max: 200 }),
  })(raw);
  let admitted = 0;
  for (const messageId of new Set(args.messageIds)) {
    // The attempt itself says it took this in (already delivered or not), so its report answers it.
    noteStarterAdmitted(ctx.db, args.threadId, messageId, args.attemptGeneration);
    const row = ctx.db.one<CommandRow>(
      "SELECT * FROM agent_commands WHERE command_id = ? AND thread_id = ? AND state IN ('pending', 'offered', 'failed')",
      messageId,
      args.threadId,
    );
    if (!row) continue;
    settleCommand(ctx, row.command_id, "delivered", row.outcome ?? "steered");
    logCommand(ctx, row.thread_id, "command_delivered", `command_delivered:${row.command_id}`, "owner:command-outbox", {
      commandId: row.command_id,
      command: row.kind,
      executor: row.executor,
      outcome: row.outcome ?? "steered",
      admittedBy: args.attemptGeneration,
    });
    admitted += 1;
  }
  return { admitted };
};

const reofferUnadmitted = (db: OwnerDb, threadId: string, now: number, applied: AgentChangeApplied): void => {
  const before = applied.threadBefore as Pick<ThreadRow, "status" | "attempt_generation"> | null;
  const thread = applied.thread as Pick<ThreadRow, "status" | "attempt_generation"> | null;
  if (!before || !ACTIVE_STATUSES.has(before.status)) return;
  if (thread && ACTIVE_STATUSES.has(thread.status) && thread.attempt_generation === before.attempt_generation) return;
  const offered = db.all<{ command_id: string }>(
    `SELECT command_id FROM agent_commands
      WHERE thread_id = ? AND state = 'offered' AND (offered_attempt IS NULL OR offered_attempt <= ?)
      ORDER BY created_at ASC`,
    threadId,
    before.attempt_generation,
  );
  offered.forEach((row, index) => {
    db.run(
      `UPDATE agent_commands SET state = 'pending', outcome = NULL, offered_attempt = NULL, updated_at = ?
        WHERE command_id = ? AND state = 'offered'`,
      now,
      row.command_id,
    );
    db.run(
      `INSERT INTO owner_jobs (id, kind, run_at, payload, attempts) VALUES (?, ?, ?, ?, 0)
       ON CONFLICT (id) DO UPDATE SET kind = excluded.kind, run_at = excluded.run_at, payload = excluded.payload, attempts = 0`,
      commandJobId(row.command_id),
      COMMAND_JOB,
      now + index,
      JSON.stringify({ messageId: row.command_id }),
    );
  });
};

agentChangeHooks.push(reofferUnadmitted);

const executorDevice = (ctx: OwnerContext, executor: ThreadExecutor): string | null =>
  (executor.kind === "dispatch" || executor.kind === "local") && executor.deviceId
    ? resolveCurrentDeviceId(ctx.db, executor.deviceId)
    : null;

/**
 * Ended commands go after COMMAND_TTL_MS, except a dropped or superseded message the thread's starter ledger still
 * holds above its acknowledged frontier: starter debt counts an input with no command as live, so deleting that row
 * would make a message that never reached the agent owed again. Those stay, without their text, until the frontier
 * passes them or the thread is deleted.
 */
const pruneCommands = (db: OwnerDb, now: number): void => {
  const cutoff = now - COMMAND_TTL_MS;
  const ledgerHolds = `state IN ('dropped', 'superseded') AND EXISTS (
       SELECT 1 FROM agent_starter_inputs s JOIN agent_threads t ON t.thread_id = s.thread_id
        WHERE s.input_id = agent_commands.command_id AND s.seq > COALESCE(t.starter_ack, 0))`;
  db.run(
    `DELETE FROM agent_commands WHERE created_at < ? AND state NOT IN ('pending', 'offered') AND NOT (${ledgerHolds})`,
    cutoff,
  );
  db.run(
    `UPDATE agent_commands SET text = '', next_json = NULL, result_json = NULL
      WHERE created_at < ? AND (text <> '' OR next_json IS NOT NULL OR result_json IS NOT NULL) AND ${ledgerHolds}`,
    cutoff,
  );
};

const recordCommand = (
  ctx: OwnerContext,
  input: ControlInput,
  executor: AgentControlExecutor,
  deviceId: string | null,
): void => {
  pruneCommands(ctx.db, ctx.now);
  ctx.db.run(
    `INSERT INTO agent_commands
       (command_id, thread_id, kind, executor, device_id, owner_generation, text, next_json, source,
        state, attempts, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?) ON CONFLICT (command_id) DO NOTHING`,
    input.commandId,
    input.thread.thread_id,
    input.kind,
    executor,
    deviceId,
    input.ownerGeneration,
    input.text,
    input.next ? JSON.stringify(input.next) : null,
    input.source,
    ctx.now,
    ctx.now,
  );
  logCommand(ctx, input.thread.thread_id, "command_received", `command_received:${input.commandId}`, input.source, {
    commandId: input.commandId,
    command: input.kind,
    executor,
    ...(deviceId ? { deviceId } : {}),
    ...input.detail,
  });
};

const logCommand = (
  ctx: OwnerContext,
  threadId: string,
  kind: "command_received" | "command_routed" | "command_delivered" | "command_dropped",
  key: string,
  source: string,
  detail: Record<string, unknown>,
): void => {
  recordAgentChange(
    ctx.db,
    { threadId, kind, key, source, detail, always: true, now: ctx.now },
    () => undefined,
  );
};

const settleCommand = (
  ctx: OwnerContext,
  commandId: string,
  state: Exclude<CommandRow["state"], "pending">,
  outcome: string,
): void => {
  ctx.db.run(
    `UPDATE agent_commands SET state = ?, outcome = ?, updated_at = ?,
       delivered_at = CASE WHEN ? = 'delivered' THEN ? ELSE delivered_at END
     WHERE command_id = ? AND (state <> 'delivered' OR ? = 'delivered')`,
    state,
    outcome,
    ctx.now,
    state,
    ctx.now,
    commandId,
    state,
  );
  commandSettled(ctx, commandId);
};

const errorReason = (error: unknown): string =>
  error instanceof RpcError
    ? (error.reason ?? error.code)
    : error instanceof Error
      ? error.message.slice(0, 200)
      : String(error).slice(0, 200);

/** A command for a computer that is offline joins that computer's shared wait; any other hold keeps its own retry. */
const retryCommand = (
  ctx: OwnerContext,
  commandId: string,
  deviceId: string | null,
  hold: Exclude<CommandHold, "stopped">,
  delay: number,
): void => {
  if (hold === "unreachable" && deviceId && !ctx.host.isDeviceOnline(deviceId)) {
    ctx.jobs.cancel(commandJobId(commandId));
    waitForDevice(ctx, deviceId);
    return;
  }
  ctx.jobs.schedule(COMMAND_JOB, ctx.now + delay, { messageId: commandId }, { id: commandJobId(commandId) });
};

const holdCommand = (
  ctx: OwnerContext,
  input: ControlInput,
  deviceId: string | null,
  reason: CommandHold,
): void => {
  if (reason !== "stopped") retryCommand(ctx, input.commandId, deviceId, reason, COMMAND_RETRY_MS);
  if (input.kind === "stop") {
    recordAgentChange(
      ctx.db,
      {
        threadId: input.thread.thread_id,
        kind: "stop_held",
        key: `stop_held:${input.commandId}`,
        source: input.source,
        detail: { commandId: input.commandId, deviceId, reason },
        always: true,
        now: ctx.now,
      },
      () => undefined,
    );
  } else {
    recordMessageLanded(ctx, input.thread.thread_id, input.commandId, "held", input.source, deviceId);
  }
};

const supersedeHeldStops = (ctx: OwnerContext, threadId: string, commandId: string): void => {
  for (const held of ctx.db.all<{ command_id: string }>(
    "SELECT command_id FROM agent_commands WHERE thread_id = ? AND kind = 'stop' AND state = 'pending'",
    threadId,
  )) {
    ctx.jobs.cancel(commandJobId(held.command_id));
    settleCommand(ctx, held.command_id, "superseded", "superseded");
    logCommand(ctx, threadId, "command_dropped", `command_dropped:${held.command_id}`, "owner:command-outbox", {
      commandId: held.command_id,
      command: "stop",
      reason: "superseded",
      by: commandId,
    });
  }
};

const MAX_STOP_FOLLOWS = 3;

const stopSuperseded = (db: OwnerDbReader, commandId: string): boolean => readCommand(db, commandId)?.state === "superseded";

const holdUndispatchedInput = (ctx: OwnerContext, thread: ThreadRow, turn: TurnRow | null, stopCommandId: string): void => {
  if (!turn?.client_msg_id) return;
  const undispatched =
    ctx.db.one<{ turn_id: string }>("SELECT turn_id FROM agent_dispatch_prompts WHERE turn_id = ?", turn.turn_id) !== null;
  if (!undispatched) return;
  const input = ctx.db.one<{ command_id: string }>(
    "SELECT command_id FROM agent_commands WHERE command_id = ? AND thread_id = ? AND kind IN ('message', 'resume') AND state = 'delivered'",
    turn.client_msg_id,
    thread.thread_id,
  );
  if (input) {
    ctx.db.run(
      "UPDATE agent_commands SET state = 'pending', outcome = ?, updated_at = ? WHERE command_id = ?",
      HELD_WHILE_STOPPED,
      ctx.now,
      input.command_id,
    );
    logCommand(ctx, thread.thread_id, "command_routed", `stop_held_inputs:${stopCommandId}:${turn.turn_id}`, "owner:command-outbox", {
      commandId: stopCommandId,
      command: "stop",
      heldInputs: [turn.client_msg_id],
    });
  }
};

const stoppedByStop = (thread: Pick<ThreadRow, "status" | "error_message">): boolean =>
  agentStanding(recordedAgentFacts({ status: thread.status, errorMessage: thread.error_message })).state === "stopped";

const stopPending = (db: OwnerDbReader, threadId: string, except: string): boolean =>
  db.one<{ found: number }>(
    "SELECT 1 AS found FROM agent_commands WHERE thread_id = ? AND kind = 'stop' AND state = 'pending' AND command_id <> ? LIMIT 1",
    threadId,
    except,
  ) !== null;

const stopOvertook = (ctx: OwnerContext, input: ControlInput): boolean => {
  if (readCommand(ctx.db, input.commandId)?.outcome === HELD_WHILE_STOPPED) return true;
  if (stopPending(ctx.db, input.thread.thread_id, input.commandId)) return true;
  const current = readThread(ctx.db, input.thread.thread_id);
  return current !== null && stoppedByStop(current) && !stoppedByStop(input.thread);
};

const inputSender = (input: ControlInput): AgentInputSender => {
  if (input.source === "owner:report-outbox" || input.source.startsWith("schedule:")) return "other";
  const from = typeof input.detail?.from === "string" ? input.detail.from : undefined;
  const requester = typeof input.detail?.requester === "string" ? input.detail.requester : undefined;
  const byStarter =
    from !== undefined
      ? sentByStarter(input.thread, { threadId: from })
      : requester !== undefined
        ? sentByStarter(input.thread, { threadId: requester })
        : true;
  return agentInputSender({ id: input.commandId, byStarter });
};

const holdInputsForStop = (ctx: OwnerContext, threadId: string, stopCommandId: string): number => {
  const pending = ctx.db.all<{ command_id: string }>(
    `SELECT command_id FROM agent_commands
      WHERE thread_id = ? AND state = 'pending' AND kind IN ('message', 'resume') AND command_id <> ?`,
    threadId,
    stopCommandId,
  );
  for (const row of pending) {
    ctx.jobs.cancel(commandJobId(row.command_id));
    ctx.db.run(
      "UPDATE agent_commands SET outcome = ?, updated_at = ? WHERE command_id = ? AND state = 'pending'",
      HELD_WHILE_STOPPED,
      ctx.now,
      row.command_id,
    );
  }
  if (pending.length > 0) {
    logCommand(ctx, threadId, "command_routed", `stop_held_inputs:${stopCommandId}`, "owner:command-outbox", {
      commandId: stopCommandId,
      command: "stop",
      heldInputs: pending.map((row) => row.command_id),
    });
  }
  return pending.length;
};

const releaseInputsAfterStop = (ctx: OwnerContext, threadId: string, resumedBy: string): void => {
  const waiting = ctx.db.all<{ command_id: string }>(
    `SELECT command_id FROM agent_commands
      WHERE thread_id = ? AND state = 'pending' AND kind IN ('message', 'resume') AND command_id <> ?
      ORDER BY created_at ASC`,
    threadId,
    resumedBy,
  );
  ctx.db.run(
    "UPDATE agent_commands SET outcome = NULL, updated_at = ? WHERE thread_id = ? AND state = 'pending' AND outcome = ?",
    ctx.now,
    threadId,
    HELD_WHILE_STOPPED,
  );
  waiting.forEach((row, index) => {
    ctx.jobs.schedule(COMMAND_JOB, ctx.now + index, { messageId: row.command_id }, { id: commandJobId(row.command_id) });
  });
};

const routeCommand = async (
  ctx: OwnerContext,
  input: ControlInput,
  executor: ThreadExecutor,
  deviceId: string | null,
): Promise<Routed> => {
  if (input.kind === "stop") return await routeStop(ctx, input, executor, deviceId);
  if (inputSender(input) === "other" && stopPending(ctx.db, input.thread.thread_id, input.commandId)) return { hold: "stopped" };
  const stopped = stoppedByStop(input.thread);
  if (
    (stopped && input.kind === "message" && agentInputAction("stopped", inputSender(input)) === "hold") ||
    readCommand(ctx.db, input.commandId)?.outcome === HELD_WHILE_STOPPED
  ) {
    return { hold: "stopped" };
  }
  const heldForStop =
    stopped ||
    ctx.db.one<{ found: number }>(
      "SELECT 1 AS found FROM agent_commands WHERE thread_id = ? AND state = 'pending' AND outcome = ? LIMIT 1",
      input.thread.thread_id,
      HELD_WHILE_STOPPED,
    ) !== null;
  const routed = await routeInput(ctx, input, executor, deviceId);
  if (heldForStop && !("hold" in routed)) releaseInputsAfterStop(ctx, input.thread.thread_id, input.commandId);
  return routed;
};

const messageOnComputer = async (ctx: OwnerContext, input: ControlInput, deviceId: string): Promise<Routed> => {
  const { thread } = input;
  const sent = await ctx.host.messageLocalAgent({
    deviceId,
    threadId: thread.thread_id,
    ownerGeneration: input.ownerGeneration,
    messageId: input.commandId,
    text: input.text,
    ...(input.kind === "message" ? { sender: inputSender(input) } : {}),
    ...(input.next?.model ? { model: input.next.model } : {}),
  });
  switch (sent.outcome) {
    case "steered":
    case "resumed":
      recordMessageLanded(ctx, thread.thread_id, input.commandId, sent.outcome, input.source, deviceId);
      return { outcome: sent.outcome };
    case "queued":
      recordMessageLanded(ctx, thread.thread_id, input.commandId, "queued", input.source, deviceId);
      return {
        outcome: "queued",
        note: `The computer running ${thread.thread_id} holds it for the agent's next step.`,
      };
    case "not_found":
      throw new RpcError(
        "NOT_FOUND",
        `${thread.thread_id} is no longer on ${await deviceName(ctx, deviceId)}. history.threads() lists who you can reach.`,
        { reason: "message_target_not_found" },
      );
    case "refused":
      throw new RpcError(
        "CONFLICT",
        `${await deviceName(ctx, deviceId)} did not accept the message for ${thread.thread_id}.`,
        { reason: "message_refused" },
      );
    default:
      return { hold: sent.outcome };
  }
};

const routeInput = async (
  ctx: OwnerContext,
  input: ControlInput,
  executor: ThreadExecutor,
  deviceId: string | null,
): Promise<Routed> => {
  const { thread } = input;
  if (input.kind === "resume" && ACTIVE_STATUSES.has(thread.status)) {
    return { outcome: "running", note: "It is already running; nothing to resume." };
  }
  switch (executor.kind) {
    case "harness": {
      const { outcome } = await ctx.host.controlHarnessAgent({
        conversationId: thread.conversation_id,
        ownerGeneration: input.ownerGeneration,
        threadId: thread.thread_id,
        commandId: input.commandId,
        kind: "message",
        text: input.text,
      });
      if (outcome !== "steered" && outcome !== "resumed") throw harnessAgentGone(thread.thread_id);
      recordSteered(ctx, thread.thread_id, null, input.commandId, input.source, {
        executor: "harness",
        delivered: outcome,
      });
      return { outcome };
    }
    case "local": {
      if (!deviceId) throw noComputer(thread.thread_id);
      return await messageOnComputer(ctx, input, deviceId);
    }
    case "dispatch": {
      if (deviceId && hostedAttemptRunning(ctx.db, thread)) {
        return await messageOnComputer(ctx, input, deviceId);
      }
      if (ACTIVE_STATUSES.has(thread.status)) {
        const turn = runningTurn(ctx.db, thread);
        if (turn && attemptWaitingToStart(ctx.db, turn.turn_id)) {
          return { hold: deviceId && (await deviceStanding(ctx, deviceId)).online ? "between_runs" : "unreachable" };
        }
        const steered = turn?.dispatch_id
          ? await ctx.host.steerDeviceAgentTurn({
              dispatchId: turn.dispatch_id,
              messageId: input.commandId,
              text: input.text,
            })
          : { delivered: false as const, reason: "not_running" as const };
        if (steered.delivered) {
          recordSteered(ctx, thread.thread_id, turn?.turn_id ?? null, input.commandId, input.source, {
            executor: "dispatch",
          });
          return { outcome: "steered" };
        }
        if (steered.reason === "unreachable" || steered.reason === "timeout") return { hold: steered.reason };
        return { hold: "between_runs" };
      }
      const destination = await assertDeviceDestination(ctx, executor.deviceId);
      const held = nextAttempt(ctx, input);
      if (held) return held;
      return destination.waiting ? { outcome: "resumed", waitingForDevice: true } : { outcome: "resumed" };
    }
    case "cloud": {
      if (ACTIVE_STATUSES.has(thread.status)) {
        const turn = runningTurn(ctx.db, thread);
        const offeredAttempt = thread.attempt_generation;
        offerBeforeSteer(ctx, input.commandId, offeredAttempt);
        let steered: Awaited<ReturnType<OwnerContext["host"]["steerAgentTurn"]>>;
        try {
          steered = await ctx.host.steerAgentTurn({
            threadId: thread.thread_id,
            conversationId: thread.conversation_id,
            ownerGeneration: input.ownerGeneration,
            messageId: input.commandId,
            text: input.text,
            ...(turn ? { expected: { turnId: turn.turn_id, attemptGeneration: offeredAttempt } } : {}),
          });
        } catch (error) {
          withdrawOffer(ctx, input.commandId, offeredAttempt);
          console.log(
            JSON.stringify({ event: "agent_steer_unconfirmed", threadId: thread.thread_id, commandId: input.commandId, reason: errorReason(error) }),
          );
          return { hold: "between_runs" };
        }
        if (!steered) withdrawOffer(ctx, input.commandId, offeredAttempt);
        if (steered) {
          recordSteered(ctx, thread.thread_id, runningTurn(ctx.db, thread)?.turn_id ?? null, input.commandId, input.source, {
            executor: "cloud",
            ...input.detail,
          });
          return steered.awaitsAdmission
            ? { outcome: "steered", offeredAttempt: steered.attemptGeneration, offeredBefore: offeredAttempt }
            : { outcome: "steered" };
        }
        const queued = ctx.db.one<{ turn_id: string }>(
          `SELECT t.turn_id FROM agent_turns t JOIN agent_dispatch_prompts p ON p.turn_id = t.turn_id
            WHERE t.thread_id = ? AND t.attempt_generation = ? LIMIT 1`,
          thread.thread_id,
          thread.attempt_generation,
        );
        if (queued) return { hold: "between_runs" };
      }
      const held = nextAttempt(ctx, input);
      if (held) return held;
      return { outcome: "resumed" };
    }
  }
};

const nextAttempt = (ctx: OwnerContext, input: ControlInput): { hold: "stopped" } | null => {
  if (stopOvertook(ctx, input)) return { hold: "stopped" };
  const current = readThread(ctx.db, input.thread.thread_id);
  if (!current || current.attempt_generation !== input.thread.attempt_generation) {
    throw threadChanged(input.thread.thread_id);
  }
  const next = input.next ?? { clientMsgId: input.commandId, fingerprint: "agent-message" };
  beginNextAttempt(ctx, current, {
    clientMsgId: next.clientMsgId,
    fingerprint: next.fingerprint,
    prompt: input.text,
    source: input.source,
    detail: { messageId: input.commandId, ...input.detail },
    sql: `UPDATE agent_threads SET
       status = 'running', attempt_generation = ?, origin_delivery_ack_at = NULL,
       result_json = NULL, error_message = NULL, updated_at = ?
     WHERE thread_id = ?`,
  });
  return null;
};

const tellComputerOfStop = async (
  ctx: OwnerContext,
  input: ControlInput,
  executor: ThreadExecutor,
  deviceId: string | null,
): Promise<{ told: "stopped"; below?: StopBelow } | { told: "unreachable" | "timeout" }> => {
  if ((executor.kind !== "local" && executor.kind !== "dispatch") || !deviceId) return { told: "stopped" };
  const sent = await ctx.host
    .stopLocalAgent({ deviceId, threadId: input.thread.thread_id, ownerGeneration: input.ownerGeneration, commandId: input.commandId })
    .catch(() => undefined);
  if (sent?.outcome === "unreachable" || sent?.outcome === "timeout") return { told: sent.outcome };
  if (sent?.outcome === "refused") {
    throw new RpcError("CONFLICT", `${await deviceName(ctx, deviceId)} did not accept the stop for ${input.thread.thread_id}.`, {
      reason: "stop_refused",
    });
  }
  const below = receiptBelow(sent?.receipt, `on ${await deviceName(ctx, deviceId)}`);
  return { told: "stopped", ...(below ? { below } : {}) };
};

const routeStop = async (
  ctx: OwnerContext,
  input: ControlInput,
  executor: ThreadExecutor,
  deviceId: string | null,
): Promise<Routed> => {
  const { thread } = input;
  if (thread.status === "waiting_for_user") {
    await markWaitingThreadStopped(ctx, thread, input.source, input.commandId);
    return { outcome: "stopped" };
  }
  if (endedWaiting(thread)) {
    const told = await tellComputerOfStop(ctx, input, executor, deviceId);
    await markEndedWaitingStopped(ctx, thread, input.source, input.commandId);
    return told.told === "stopped" ? { outcome: "stopped", ...(told.below ? { below: told.below } : {}) } : { hold: told.told };
  }
  if (stoppedByStop(thread) && (readCommand(ctx.db, input.commandId)?.attempts ?? 0) > 0) {
    const told = await tellComputerOfStop(ctx, input, executor, deviceId);
    return told.told === "stopped" ? { outcome: "stopped", ...(told.below ? { below: told.below } : {}) } : { hold: told.told };
  }
  if (!ACTIVE_STATUSES.has(thread.status)) {
    return {
      outcome: "not_running",
      note: `It had already ${thread.status === "canceled" ? "stopped" : thread.status}; nothing was running.`,
    };
  }
  switch (executor.kind) {
    case "cloud": {
      const follows = input.stopFollows ?? 0;
      const cancelRequestId = follows === 0 ? input.commandId : `${input.commandId}:g${thread.attempt_generation}`.slice(0, 128);
      const stopped = await stopCloudAttempt(ctx, thread, input.ownerGeneration, cancelRequestId, input.source);
      if (stopSuperseded(ctx.db, input.commandId)) return { outcome: "stopped" };
      const after = readThread(ctx.db, thread.thread_id);
      if (after && after.attempt_generation !== thread.attempt_generation && ACTIVE_STATUSES.has(after.status) && follows < MAX_STOP_FOLLOWS) {
        const next = threadExecutor(after);
        const began = runningTurn(ctx.db, after);
        const routed = await routeStop(ctx, { ...input, thread: after, stopFollows: follows + 1 }, next, executorDevice(ctx, next));
        if (!stopSuperseded(ctx.db, input.commandId)) holdUndispatchedInput(ctx, after, began, input.commandId);
        return routed;
      }
      if (stopped === "changed") throw threadChanged(thread.thread_id);
      if (stopped === "pending") return { hold: "timeout" };
      return { outcome: "stopped" };
    }
    case "harness": {
      const { outcome } = await ctx.host.controlHarnessAgent({
        conversationId: thread.conversation_id,
        ownerGeneration: input.ownerGeneration,
        threadId: thread.thread_id,
        commandId: input.commandId,
        kind: "stop",
      });
      if (outcome === "stopped") return { outcome: "stopped" };
      if (outcome === "pending") return { hold: "timeout" };
      await settleCloudAttempt(ctx, thread, {
        status: "canceled",
        errorMessage: AGENT_STOPPED_REASON,
        source: input.source,
        detail: { commandId: input.commandId, stopped: true, executorGone: outcome },
      });
      return { outcome: "not_running", note: "Its conversation's Stella reports it is not running now, so it is recorded as stopped." };
    }
    case "dispatch": {
      const hosted = hostedAttemptRunning(ctx.db, thread);
      await stopDeviceAttempt(ctx, thread, input.commandId, input.source);
      if (!hosted) return { outcome: "stopped" };
      const told = await tellComputerOfStop(ctx, input, executor, deviceId);
      return told.told === "stopped" ? { outcome: "stopped", ...(told.below ? { below: told.below } : {}) } : { hold: told.told };
    }
    case "local": {
      if (!deviceId) throw noComputer(thread.thread_id);
      const sent = await ctx.host.stopLocalAgent({
        deviceId,
        threadId: thread.thread_id,
        ownerGeneration: input.ownerGeneration,
        commandId: input.commandId,
      });
      const name = await deviceName(ctx, deviceId);
      const below = receiptBelow(sent.receipt, `on ${name}`);
      switch (sent.outcome) {
        case "stopped":
        case "paused":
          if (sent.receipt?.root === "held") {
            return {
              outcome: "held",
              note: sent.receipt.note ?? `It had moved ${sent.receipt.where ?? "elsewhere"}; its stop is held there and applied once it can be.`,
              ...(below ? { below } : {}),
            };
          }
          await markLocalThreadStopped(ctx, thread, input.source, input.commandId);
          return { outcome: "stopped", ...(below ? { below } : {}) };
        case "not_running":
        case "not_found":
          return {
            outcome: "not_running",
            note: `${name} reports it is not running there now.`,
            ...(below ? { below } : {}),
          };
        case "refused":
          throw new RpcError(
            "CONFLICT",
            `${await deviceName(ctx, deviceId)} did not accept the stop for ${thread.thread_id}.`,
            { reason: "stop_refused" },
          );
        default:
          return { hold: sent.outcome };
      }
    }
  }
};

const commandResult = async (
  ctx: OwnerContext,
  input: ControlInput,
  executor: ThreadExecutor,
  deviceId: string | null,
  routed: Routed,
): Promise<AgentControlResult> => {
  const threadId = input.thread.thread_id;
  const device = deviceId ? await deviceStanding(ctx, deviceId) : null;
  const where = device ? `on ${device.name}` : "in Stella's cloud";
  const current = readThread(ctx.db, threadId) ?? input.thread;
  let outcome: AgentControlOutcome;
  let note: string | undefined;
  const offlineName = device
    ? `${device.name}${device.lastSeenAt !== undefined ? ` (last seen ${new Date(device.lastSeenAt).toISOString()})` : ""}`
    : "that computer";
  if ("hold" in routed && routed.hold === "stopped") {
    outcome = "held";
    note = stoppedByStop(current)
      ? `${threadId} is stopped, so this waits and reaches it when someone resumes it with send_message. It does not start it again.`
      : `${threadId} has a stop on its way, so this waits behind it and reaches it when someone resumes it with send_message. It does not start it again.`;
  } else if ("hold" in routed && routed.hold === "between_runs") {
    outcome = "queued";
    note = `It is between runs ${where} (starting up, reconnecting or just finishing), so the message waits and reaches it at its next step, or starts its next run if this one ended. No need to send it again.`;
  } else if ("hold" in routed) {
    const name = device?.name ?? "that computer";
    outcome = "held";
    note =
      input.kind === "stop"
        ? routed.hold === "unreachable"
          ? `${name} is offline right now, so it could not stop yet. The stop is held and applied the moment ${name} reconnects (it waits up to a week), unless you message the agent first. If you redo its work elsewhere meanwhile, this stop keeps the old one from carrying on there.`
          : `${name} did not answer in time. The stop is offered again until ${name} answers.`
        : routed.hold === "unreachable"
            ? `${offlineName} is offline. The message waits and is delivered to ${threadId} when ${name} reconnects, however long that takes.`
            : `${name} did not answer in time. The message is offered to ${threadId} again until ${name} answers.`;
  } else if (input.kind !== "stop" && routed.outcome === "resumed" && routed.waitingForDevice && device && !device.online) {
    outcome = "held";
    note = `${offlineName} is offline. The message is held, and ${threadId}'s next run starts with it when ${device.name} reconnects.`;
  } else {
    outcome = routed.outcome;
    note = routed.note;
    if (executor.kind === "dispatch" && input.kind === "stop" && outcome === "stopped" && device && !device.online) {
      note = `${device.name} is offline right now. The agent is recorded as stopped, and the stop is held for ${device.name}: it stops there the moment ${device.name} reconnects (the stop waits up to a week), so it won't carry on there if you redo its work elsewhere.`;
    }
  }
  return {
    threadId,
    command: input.kind,
    outcome,
    status: current.status,
    attemptGeneration: current.attempt_generation,
    executor: executor.kind,
    where,
    ...(note ? { note } : {}),
    ...("hold" in routed ? {} : (routed.below ?? {})),
  };
};

const harnessAgentGone = (threadId: string): RpcError =>
  new RpcError(
    "NOT_FOUND",
    `${threadId} is no longer held by its conversation's Stella in the cloud. history.threads() lists who you can reach.`,
    { reason: "message_target_not_found" },
  );

const noComputer = (threadId: string): RpcError =>
  new RpcError("CONFLICT", `${threadId} has no computer to deliver the control to.`, {
    reason: "thread_local_to_device",
  });

const deviceName = async (ctx: OwnerContext, deviceId: string): Promise<string> =>
  (await deviceLabels(ctx)).get(deviceId) || "that computer";

const recordMessageLanded = (
  ctx: OwnerContext,
  threadId: string,
  messageId: string,
  delivered: "steered" | "resumed" | "queued" | "held",
  source: string,
  deviceId: string | null,
): void => {
  const kind = delivered === "steered" ? "steered" : delivered === "resumed" ? "resume_requested" : "input_queued";
  recordAgentChange(
    ctx.db,
    {
      threadId,
      kind,
      key: `${kind}:${threadId}:${messageId}${kind === "input_queued" ? `:${delivered}` : ""}`,
      source,
      detail: {
        messageId,
        ...(deviceId ? { deviceId } : {}),
        ...(kind === "input_queued" ? { heldBy: delivered === "held" ? "owner" : "device" } : {}),
      },
      always: true,
      now: ctx.now,
    },
    () => undefined,
  );
};

const commandRetryDelay = (hold: Exclude<CommandHold, "stopped">, attempts: number): number =>
  hold === "unreachable"
    ? Math.max(COMMAND_RETRY_MS, deviceWaitDelay(attempts))
    : Math.min(60_000, Math.max(COMMAND_RETRY_MS, deviceWaitDelay(attempts)));

const attemptWaitingToStart = (db: OwnerDbReader, turnId: string): boolean =>
  db.one<{ id: string }>("SELECT id FROM owner_jobs WHERE id = ?", `dispatch:${turnId}`) !== null;

const coveredScheduleFire = async (
  ctx: OwnerContext,
  input: ControlInput,
  deviceId: string | null,
): Promise<Routed | null> => {
  if (input.kind !== "message" || !input.source.startsWith("schedule:")) return null;
  const thread = input.thread;
  const heldEarlier = ctx.db.one<{ command_id: string }>(
    `SELECT command_id FROM agent_commands
      WHERE thread_id = ? AND source = ? AND command_id <> ? AND state = 'pending' AND text = ? LIMIT 1`,
    thread.thread_id,
    input.source,
    input.commandId,
    input.text,
  );
  let waiting = Boolean(heldEarlier);
  if (!waiting && ACTIVE_STATUSES.has(thread.status)) {
    const turn = runningTurn(ctx.db, thread);
    waiting = Boolean(
      turn &&
        attemptWaitingToStart(ctx.db, turn.turn_id) &&
        ctx.db.one<{ command_id: string }>(
          `SELECT command_id FROM agent_commands
            WHERE thread_id = ? AND source = ? AND command_id <> ? AND created_at >= ?
              AND state IN ('pending', 'offered', 'delivered') AND text = ? LIMIT 1`,
          thread.thread_id,
          input.source,
          input.commandId,
          turn.created_at,
          input.text,
        ),
    );
  }
  if (!waiting) return null;
  const name = deviceId ? (await deviceStanding(ctx, deviceId)).name : "its computer";
  return {
    outcome: "queued",
    note: `An earlier run of this schedule is still waiting for ${name}. It runs once when ${name} is back, which covers this one.`,
  };
};

const RETRY_REASONS = new Set(["thread_changed", "thread_starting", "thread_busy", "device_unreachable"]);

const isScheduledFireCommand = (row: Pick<CommandRow, "kind" | "command_id" | "source">): boolean =>
  row.kind === "message" && (row.source.startsWith("schedule:") || row.command_id.startsWith("schedule:"));

/** A held report that an agent failed no longer holds once that agent has another attempt, or did not end failed after all. */
const failureOutdated = (db: OwnerDbReader, row: Pick<CommandRow, "command_id" | "source">): boolean =>
  row.source === REPORT_OUTBOX_SOURCE &&
  db.one(
    `SELECT 1 AS found FROM agent_report_outbox o JOIN agent_threads t ON t.thread_id = o.thread_id
      WHERE o.report_id = ? AND o.kind = 'report' AND o.outcome = 'failed'
        AND (t.attempt_generation <> o.attempt_generation OR t.status <> 'failed')`,
    row.command_id,
  ) !== null;

const neverExpires = (row: Pick<CommandRow, "kind" | "command_id" | "source">): boolean =>
  row.source === REPORT_OUTBOX_SOURCE || isScheduledFireCommand(row);

const runCommand = async (ctx: OwnerContext, payload: { messageId?: unknown }): Promise<void> => {
  if (typeof payload?.messageId !== "string") return;
  const row = ctx.db.one<CommandRow>(
    "SELECT * FROM agent_commands WHERE command_id = ? AND state = 'pending'",
    payload.messageId,
  );
  if (!row) return;
  if (failureOutdated(ctx.db, row)) {
    dropCommand(ctx, row, SUPERSEDED_REPORT);
    return;
  }
  if (!neverExpires(row) && ctx.now - row.created_at >= COMMAND_WAIT_MS[row.kind]) {
    dropCommand(ctx, row, "expired");
    return;
  }
  const overdue = ctx.now - row.created_at >= COMMAND_WAIT_MS[row.kind];
  const thread = readThread(ctx.db, row.thread_id);
  if (!thread || (thread.owner_generation !== null && thread.owner_generation !== row.owner_generation)) {
    dropCommand(ctx, row, "not_found");
    return;
  }
  const executor = threadExecutor(thread);
  const deviceId = executorDevice(ctx, executor);
  ctx.db.run(
    "UPDATE agent_commands SET attempts = attempts + 1, updated_at = ? WHERE command_id = ?",
    ctx.now,
    row.command_id,
  );
  const input: ControlInput = {
    commandId: row.command_id,
    kind: row.kind,
    thread,
    ownerGeneration: row.owner_generation,
    text: row.text,
    source: "owner:command-outbox",
    ...(row.next_json ? { next: JSON.parse(row.next_json) as NextAttempt } : {}),
  };
  let routed: Routed;
  try {
    routed = await routeCommand(ctx, input, executor, deviceId);
  } catch (error) {
    const reason = errorReason(error);
    if (RETRY_REASONS.has(reason) || (error instanceof RpcError && error.code === "UNAVAILABLE")) {
      const hold = reason === "device_unreachable" ? "unreachable" : "between_runs";
      retryCommand(ctx, row.command_id, deviceId, hold, overdue ? OVERDUE_REPORT_RETRY_MS : commandRetryDelay(hold, row.attempts));
      return;
    }
    dropCommand(ctx, { ...row, attempts: row.attempts + 1 }, reason);
    return;
  }
  if ("hold" in routed) {
    if (routed.hold === "stopped") {
      ctx.db.run("UPDATE agent_commands SET outcome = ?, updated_at = ? WHERE command_id = ?", HELD_WHILE_STOPPED, ctx.now, row.command_id);
      return;
    }
    retryCommand(ctx, row.command_id, deviceId, routed.hold, overdue ? OVERDUE_REPORT_RETRY_MS : commandRetryDelay(routed.hold, row.attempts));
    return;
  }
  if (routed.offeredAttempt !== undefined) {
    settleOffer(ctx, row.command_id, routed.outcome, routed.offeredAttempt, routed.offeredBefore);
    commandSettled(ctx, row.command_id);
    return;
  }
  if (readCommand(ctx.db, row.command_id)?.state === "delivered") return;
  settleCommand(ctx, row.command_id, "delivered", routed.outcome);
  logCommand(ctx, row.thread_id, "command_delivered", `command_delivered:${row.command_id}`, "owner:command-outbox", {
    commandId: row.command_id,
    command: row.kind,
    executor: executor.kind,
    ...(deviceId ? { deviceId } : {}),
    outcome: routed.outcome,
    attempts: row.attempts + 1,
  });
};

const dropCommand = (ctx: OwnerContext, row: CommandRow, reason: string): void => {
  if (readCommand(ctx.db, row.command_id)?.state === "delivered") return;
  settleCommand(ctx, row.command_id, "dropped", reason);
  logCommand(ctx, row.thread_id, "command_dropped", `command_dropped:${row.command_id}`, "owner:command-outbox", {
    commandId: row.command_id,
    command: row.kind,
    reason,
    attempts: row.attempts,
  });
  deriveAgentReport(ctx.db, row.thread_id, ctx.now);
};

const flushDeviceCommands = (ctx: OwnerContext, raw: unknown): { scheduled: number } => {
  const { deviceId } = object({ deviceId: id(256) })(raw);
  let scheduled = 0;
  for (const row of ctx.db.all<{ command_id: string; device_id: string | null; thread_id: string }>(
    "SELECT command_id, device_id, thread_id FROM agent_commands WHERE state = 'pending' ORDER BY created_at ASC",
  )) {
    const thread = readThread(ctx.db, row.thread_id);
    const current = thread ? executorDevice(ctx, threadExecutor(thread)) : null;
    const held = row.device_id ? resolveCurrentDeviceId(ctx.db, row.device_id) : null;
    if (current !== deviceId && held !== deviceId) continue;
    ctx.jobs.schedule(COMMAND_JOB, ctx.now + scheduled, { messageId: row.command_id }, { id: commandJobId(row.command_id) });
    scheduled += 1;
  }
  resumeWaitingReports(ctx, deviceId);
  ctx.jobs.cancel(deviceWaitJobId(deviceId));
  return { scheduled };
};

/** The shared check for a computer that is still offline: lets go what expired, changed or moved meanwhile, keeps the rest. */
const runDeviceWait = (ctx: OwnerContext, payload: { deviceId?: unknown; waits?: unknown }): void => {
  const deviceId = payload?.deviceId;
  if (typeof deviceId !== "string") return;
  if (ctx.host.isDeviceOnline(deviceId)) {
    flushDeviceCommands(ctx, { deviceId });
    return;
  }
  const current = resolveCurrentDeviceId(ctx.db, deviceId);
  if (current !== deviceId) {
    moveDeviceWait(ctx, deviceId, current);
    return;
  }
  let waiting = 0;
  let released = 0;
  let newest = 0;
  for (const row of ctx.db.all<CommandRow>(
    `SELECT * FROM agent_commands c WHERE state = 'pending' AND COALESCE(outcome, '') <> ?
        AND NOT EXISTS (SELECT 1 FROM owner_jobs j WHERE j.id = 'devmsg:' || c.command_id)
      ORDER BY created_at ASC`,
    HELD_WHILE_STOPPED,
  )) {
    const thread = readThread(ctx.db, row.thread_id);
    const there = thread ? executorDevice(ctx, threadExecutor(thread)) : null;
    if (there !== deviceId && (there !== null || (row.device_id && resolveCurrentDeviceId(ctx.db, row.device_id) !== deviceId))) continue;
    const ended =
      there === null ||
      (thread!.owner_generation !== null && thread!.owner_generation !== row.owner_generation) ||
      (!neverExpires(row) && ctx.now - row.created_at >= COMMAND_WAIT_MS[row.kind]) ||
      failureOutdated(ctx.db, row);
    if (ended) {
      ctx.jobs.schedule(COMMAND_JOB, ctx.now + released, { messageId: row.command_id }, { id: commandJobId(row.command_id) });
      released += 1;
      continue;
    }
    waiting += 1;
    newest = Math.max(newest, row.created_at);
  }
  const reports = checkWaitingReports(ctx, deviceId);
  if (waiting + reports.waiting === 0) return;
  newest = Math.max(newest, reports.newest);
  const waits = (typeof payload.waits === "number" ? payload.waits : 0) + 1;
  ctx.jobs.schedule(
    DEVICE_WAIT_JOB,
    ctx.now + (ctx.now - newest >= DEVICE_AVAILABILITY_WAIT_MS ? OVERDUE_REPORT_RETRY_MS : deviceWaitDelay(waits)),
    { deviceId, waits },
    { id: deviceWaitJobId(deviceId) },
  );
};

type ControlArgs = AgentThreadCalls["agentThreads.control"]["args"];

const controlRequest = async (ctx: OwnerContext, args: ControlArgs): Promise<AgentControlResult> => {
  if (!CONTROL_REQUEST_ID_PATTERN.test(args.commandId)) {
    throw new RpcError("BAD_REQUEST", "That request could not be sent. Try again.");
  }
  const { command } = args;
  const requested = args.threadId.trim();
  const commandId = command.kind === "stop" ? `stop:${args.commandId}` : args.commandId;
  const prior = readCommand(ctx.db, commandId);
  if (prior?.result_json && prior.state !== "failed") return JSON.parse(prior.result_json) as AgentControlResult;
  if (command.kind === "stop") {
    const stopped = await stopAgent(ctx, {
      ownerGeneration: args.ownerGeneration,
      conversationId: args.conversationId,
      threadId: requested,
      controlRequestId: args.commandId,
    });
    const recorded = readCommand(ctx.db, commandId);
    if (recorded?.result_json) return JSON.parse(recorded.result_json) as AgentControlResult;
    return {
      threadId: stopped.threadId,
      command: "stop",
      outcome: stopped.outcome,
      where: stopped.where,
      ...(stopped.note ? { note: stopped.note } : {}),
    };
  }
  const text = (command.kind === "resume" ? command.text?.trim() || RESUME_TEXT : command.text.trim());
  if (!text || text.length > AGENT_MESSAGE_MAX_CHARS) {
    throw new RpcError("BAD_REQUEST", `A message must be 1 to ${AGENT_MESSAGE_MAX_CHARS} characters.`);
  }
  const target = senderStella(ctx, requested, command.from, args.conversationId);
  if (target === command.from.threadId) {
    throw new RpcError("BAD_REQUEST", "That thread_id is the sender's own.");
  }
  await assertGeneration(ctx, args.ownerGeneration);
  const resolved = readConversationThread(ctx.db, args.conversationId, target)?.thread_id ?? target;
  limitAgentMessages(ctx, command.from.threadId, resolved);
  return await deliverAgentMessage(ctx, {
    ownerGeneration: args.ownerGeneration,
    commandId,
    to: resolved,
    text,
    from: command.from,
    kind: command.kind,
    source: `${ctx.caller ? "client" : "cloud"}:${args.conversationId}`,
  });
};

type StopArgs = AgentThreadCalls["agentThreads.stop"]["args"];
type StopResult = AgentThreadCalls["agentThreads.stop"]["result"];

const runningTurn = (db: OwnerDbReader, thread: ThreadRow): TurnRow | null =>
  db.one<TurnRow>(
    `SELECT * FROM agent_turns WHERE thread_id = ? AND attempt_generation = ?
       AND status = 'running' ORDER BY created_at DESC LIMIT 1`,
    thread.thread_id,
    thread.attempt_generation,
  );

const stopCloudAttempt = async (
  ctx: OwnerContext,
  thread: ThreadRow,
  ownerGeneration: string,
  cancelRequestId: string,
  source: string,
): Promise<"stopped" | "changed" | "pending"> => {
  const turn = runningTurn(ctx.db, thread);
  if (!turn) {
    await settleCloudAttempt(ctx, thread, {
      status: "canceled",
      errorMessage: AGENT_STOPPED_REASON,
      source,
      detail: { cancelRequestId, stopped: true, executorGone: true },
    });
    return "stopped";
  }
  const outcome = await ctx.host.cancelAgentTurn({
    threadId: thread.thread_id,
    conversationId: thread.conversation_id,
    turnId: turn.turn_id,
    attemptGeneration: thread.attempt_generation,
    ownerGeneration,
    cancelRequestId,
  });
  if (outcome === "changed" || outcome === "pending") return outcome;
  const now = Date.now();
  recordAgentChange(
    ctx.db,
    {
      threadId: thread.thread_id,
      turnId: turn.turn_id,
      kind: endedKind,
      outcome: "canceled",
      source,
      detail: { cancelRequestId, stopped: true },
      now,
    },
    () => {
      ctx.db.run(
        "UPDATE agent_turns SET status = 'canceled', updated_at = ? WHERE turn_id = ?",
        now,
        turn.turn_id,
      );
      ctx.db.run(
        `UPDATE agent_threads SET status = 'canceled', error_message = ?, updated_at = ?
          WHERE thread_id = ? AND attempt_generation = ? AND status = 'running'`,
        AGENT_STOPPED_REASON,
        now,
        thread.thread_id,
        thread.attempt_generation,
      );
    },
  );
  ctx.jobs.cancel(`dispatch:${turn.turn_id}`);
  return "stopped";
};

const settleCloudAttempt = async (
  ctx: OwnerContext,
  thread: ThreadRow,
  input: {
    from?: readonly string[];
    status: TerminalStatus;
    errorMessage: string | null;
    finalText?: string;
    source: string;
    detail: Record<string, unknown>;
  },
): Promise<boolean> => {
  let settled = false;
  recordAgentChange(
    ctx.db,
    {
      threadId: thread.thread_id,
      kind: endedKind,
      outcome: input.status,
      source: input.source,
      detail: input.detail,
      now: ctx.now,
    },
    () => {
      const current = readThread(ctx.db, thread.thread_id);
      if (
        !current ||
        current.attempt_generation !== thread.attempt_generation ||
        !(input.from ? input.from.includes(current.status) : ACTIVE_STATUSES.has(current.status))
      ) {
        return;
      }
      ctx.db.run(
        `UPDATE agent_threads SET status = ?, result_json = ?, error_message = ?, updated_at = MAX(updated_at + 1, ?)
          WHERE thread_id = ?`,
        input.status,
        input.finalText !== undefined ? JSON.stringify({ finalText: input.finalText }) : null,
        input.errorMessage,
        ctx.now,
        thread.thread_id,
      );
      ctx.db.run(
        `UPDATE agent_turns SET status = ?, updated_at = ?
          WHERE thread_id = ? AND attempt_generation = ? AND status IN ('running', 'waiting_for_user')`,
        input.status,
        ctx.now,
        thread.thread_id,
        thread.attempt_generation,
      );
      settled = true;
    },
  );
  if (!settled) return false;
  for (const turn of ctx.db.all<{ turn_id: string }>(
    "SELECT turn_id FROM agent_turns WHERE thread_id = ? AND attempt_generation = ?",
    thread.thread_id,
    thread.attempt_generation,
  )) {
    ctx.jobs.cancel(`dispatch:${turn.turn_id}`);
  }
  const ended = readThread(ctx.db, thread.thread_id);
  if (ended) {
    await postAgentLifecycleCard(ctx, ended, {
      kind: input.status,
      text: input.status === "completed" ? (input.finalText ?? null) : input.errorMessage,
    });
  }
  return true;
};

const LIVENESS_JOB = "agentThreads.liveness";
const LIVENESS_EVERY_MS = 10 * 60_000;
const LIVENESS_RECHECK_MS = 3 * 60_000;
const LIVENESS_GONE_CHECKS = 2;
const LIVENESS_PATIENT_CHECKS = 20;
const LIVENESS_STARTING_MS = 30 * 60_000;
const livenessJobId = (threadId: string): string => `liveness:${threadId}`;

type LivenessJob = { threadId: string; attemptGeneration: number; gone?: number; finishing?: number; silent?: number };

const LIVENESS_SETTLED: Record<"gone" | "finishing" | "silent", string> = {
  gone: "Stella lost track of this agent: it is no longer running in Stella's cloud, and its result never arrived. send_message starts it again.",
  finishing: "This agent finished, but its result never reached Stella. send_message starts it again.",
  silent: "Stella could not reach this agent for over an hour. send_message starts it again.",
};

const watchedByLiveness = (thread: ThreadRow): boolean => {
  const kind = threadExecutor(thread).kind;
  return kind === "cloud" || kind === "harness";
};

const armLiveness = (jobs: OwnerJobs, thread: ThreadRow, at: number): void => {
  if (!watchedByLiveness(thread)) return;
  jobs.schedule(
    LIVENESS_JOB,
    at,
    { threadId: thread.thread_id, attemptGeneration: thread.attempt_generation } satisfies LivenessJob,
    { id: livenessJobId(thread.thread_id) },
  );
};

const checkLiveness = async (ctx: OwnerContext, raw: unknown): Promise<void> => {
  const job = raw as Partial<LivenessJob> | null;
  if (typeof job?.threadId !== "string") return;
  const thread = readThread(ctx.db, job.threadId);
  if (!thread || !ACTIVE_STATUSES.has(thread.status) || !watchedByLiveness(thread) || !thread.owner_generation) return;
  const counts =
    job.attemptGeneration === thread.attempt_generation
      ? { gone: job.gone ?? 0, finishing: job.finishing ?? 0, silent: job.silent ?? 0 }
      : { gone: 0, finishing: 0, silent: 0 };
  const again = (delay: number, next: typeof counts) =>
    ctx.jobs.schedule(
      LIVENESS_JOB,
      ctx.now + delay,
      { threadId: thread.thread_id, attemptGeneration: thread.attempt_generation, ...next } satisfies LivenessJob,
      { id: livenessJobId(thread.thread_id) },
    );
  const turn = ctx.db.one<TurnRow>(
    "SELECT * FROM agent_turns WHERE thread_id = ? AND attempt_generation = ? ORDER BY created_at DESC LIMIT 1",
    thread.thread_id,
    thread.attempt_generation,
  );
  const starting =
    turn !== null &&
    ctx.now - turn.created_at < LIVENESS_STARTING_MS &&
    ctx.db.one<{ turn_id: string }>("SELECT turn_id FROM agent_dispatch_prompts WHERE turn_id = ?", turn.turn_id) !== null;
  if (starting) {
    again(LIVENESS_RECHECK_MS, counts);
    return;
  }
  let state: CloudAgentAttemptState | "silent";
  try {
    state = await ctx.host.agentAttemptState({
      threadId: thread.thread_id,
      conversationId: thread.conversation_id,
      ...(turn ? { turnId: turn.turn_id } : {}),
      attemptGeneration: thread.attempt_generation,
      ownerGeneration: thread.owner_generation,
      harness: threadExecutor(thread).kind === "harness",
      execution: thread.execution_json ? parseCloudExecutionSelection(JSON.parse(thread.execution_json)) : null,
    });
  } catch {
    state = "silent";
  }
  if (state === "running") {
    again(LIVENESS_EVERY_MS, { gone: 0, finishing: 0, silent: 0 });
    return;
  }
  const verdict = typeof state === "object" ? "gone" : state;
  const next = { ...counts, [verdict]: counts[verdict] + 1 };
  if (next[verdict] < (verdict === "gone" ? LIVENESS_GONE_CHECKS : LIVENESS_PATIENT_CHECKS)) {
    again(LIVENESS_RECHECK_MS, next);
    return;
  }
  await settleCloudAttempt(
    ctx,
    thread,
    typeof state === "object"
      ? {
          status: state.ended,
          errorMessage: state.ended === "completed" ? null : clip(state.text || LIVENESS_SETTLED.finishing, 2_000),
          ...(state.ended === "completed" ? { finalText: state.text } : {}),
          source: "owner:liveness",
          detail: { liveness: "ended", ...next },
        }
      : {
          status: "failed",
          errorMessage: LIVENESS_SETTLED[verdict],
          source: "owner:liveness",
          detail: { liveness: verdict, ...next },
        },
  );
};

const markLocalThreadStopped = async (
  ctx: OwnerContext,
  thread: ThreadRow,
  source: string,
  commandId: string,
): Promise<void> => {
  recordAgentChange(
    ctx.db,
    {
      threadId: thread.thread_id,
      kind: endedKind,
      outcome: "canceled",
      source,
      detail: { commandId, executor: "local", stopped: true },
      now: ctx.now,
    },
    () =>
      ctx.db.run(
        `UPDATE agent_threads SET status = 'canceled', error_message = ?, updated_at = ?
          WHERE thread_id = ? AND attempt_generation = ? AND status = 'running'`,
        AGENT_STOPPED_REASON,
        ctx.now,
        thread.thread_id,
        thread.attempt_generation,
      ),
  );
  const stopped = readThread(ctx.db, thread.thread_id);
  if (stopped?.status === "canceled" && stopped.attempt_generation === thread.attempt_generation) {
    await postAgentLifecycleCard(ctx, stopped, { kind: "canceled", text: AGENT_STOPPED_REASON });
  }
};

const markWaitingThreadStopped = async (
  ctx: OwnerContext,
  thread: ThreadRow,
  source: string,
  commandId: string,
): Promise<void> => {
  recordAgentChange(
    ctx.db,
    {
      threadId: thread.thread_id,
      kind: endedKind,
      outcome: "canceled",
      source,
      detail: { commandId, wasWaitingForUser: true, stopped: true },
      now: ctx.now,
    },
    () => {
      ctx.jobs.cancel(`usage-limit:agent:${thread.thread_id}`);
      ctx.db.run(
        `UPDATE agent_turns SET status = 'canceled', updated_at = ?
          WHERE thread_id = ? AND attempt_generation = ? AND status = 'waiting_for_user'`,
        ctx.now,
        thread.thread_id,
        thread.attempt_generation,
      );
      ctx.db.run(
        `UPDATE agent_threads SET status = 'canceled', error_message = ?, updated_at = ?
          WHERE thread_id = ? AND attempt_generation = ? AND status = 'waiting_for_user'`,
        AGENT_STOPPED_REASON,
        ctx.now,
        thread.thread_id,
        thread.attempt_generation,
      );
    },
  );
  const stopped = readThread(ctx.db, thread.thread_id);
  if (stopped?.status === "canceled" && stopped.attempt_generation === thread.attempt_generation) {
    await postAgentLifecycleCard(ctx, stopped, { kind: "canceled", text: AGENT_STOPPED_REASON });
  }
};

const markEndedWaitingStopped = async (
  ctx: OwnerContext,
  thread: ThreadRow,
  source: string,
  commandId: string,
): Promise<void> => {
  const said = (() => {
    try {
      const parsed = JSON.parse(thread.result_json ?? "null") as { finalText?: unknown } | null;
      return typeof parsed?.finalText === "string" ? parsed.finalText : "";
    } catch {
      return "";
    }
  })();
  recordAgentChange(
    ctx.db,
    {
      threadId: thread.thread_id,
      kind: endedKind,
      outcome: "canceled",
      source,
      detail: { commandId, wasWaiting: resultWaitingFor(thread.result_json) ?? true, stopped: true },
      now: ctx.now,
    },
    () =>
      ctx.db.run(
        `UPDATE agent_threads SET status = 'canceled', result_json = ?, error_message = ?, updated_at = ?
          WHERE thread_id = ? AND attempt_generation = ? AND status = 'completed'`,
        JSON.stringify({ finalText: said }),
        AGENT_STOPPED_REASON,
        ctx.now,
        thread.thread_id,
        thread.attempt_generation,
      ),
  );
  const stopped = readThread(ctx.db, thread.thread_id);
  if (stopped?.status === "canceled" && stopped.attempt_generation === thread.attempt_generation) {
    await postAgentLifecycleCard(ctx, stopped, { kind: "canceled", text: AGENT_STOPPED_REASON });
  }
};

const wakeWaitingStarter = async (
  ctx: OwnerContext,
  stopped: ThreadRow,
  input: { commandId: string; ownerGeneration: string; source: string; from: AgentMessageSender },
): Promise<void> => {
  if (!stopped.parent_thread_id) return;
  const starter = readThread(ctx.db, stopped.parent_thread_id);
  if (!starter || !endedWaiting(starter) || liveDescendants(ctx.db, starter.thread_id).length > 0) return;
  try {
    await controlAgent(ctx, {
      commandId: `${input.commandId}>wake:${starter.thread_id}`,
      kind: "message",
      thread: starter,
      ownerGeneration: input.ownerGeneration,
      text: formatAgentMessage(
        input.from,
        helperStoppedText({ threadId: stopped.thread_id, description: stopped.description }),
        sentByStarter(starter, input.from) ? { starter: true } : undefined,
      ),
      source: input.source,
      detail: { from: input.from.threadId, helperStopped: stopped.thread_id },
      next: { clientMsgId: `${input.commandId}>wake`, fingerprint: "agent-message" },
    });
  } catch (error) {
    logCommand(ctx, starter.thread_id, "command_dropped", `command_dropped:${input.commandId}>wake`, input.source, {
      commandId: `${input.commandId}>wake`,
      command: "message",
      reason: errorReason(error),
    });
  }
};

const deviceStanding = async (
  ctx: OwnerContext,
  deviceId: string,
): Promise<{ name: string; online: boolean; lastSeenAt?: number }> => {
  try {
    const current = resolveCurrentDeviceId(ctx.db, deviceId);
    const device = (await ctx.host.deviceDestinations()).find((candidate) => candidate.deviceId === current);
    return {
      name: device?.label?.trim() || "that computer",
      online: device?.online === true,
      ...(device?.lastSeenAt !== undefined ? { lastSeenAt: device.lastSeenAt } : {}),
    };
  } catch {
    return { name: "that computer", online: false };
  }
};

const stoppableDescendants = (db: OwnerDbReader, threadId: string): ThreadRow[] =>
  db
    .all<ThreadRow & { pending_input: number }>(
      `WITH RECURSIVE tree(thread_id, depth) AS (
         SELECT thread_id, 1 FROM agent_threads WHERE parent_thread_id = ? AND thread_id <> ?
         UNION
         SELECT child.thread_id, tree.depth + 1 FROM agent_threads child
           JOIN tree ON child.parent_thread_id = tree.thread_id
          WHERE tree.depth < 16
       )
       SELECT t.*, EXISTS (SELECT 1 FROM agent_commands c
                            WHERE c.thread_id = t.thread_id AND c.state IN ('pending', 'offered') AND c.kind IN ('message', 'resume')) AS pending_input
         FROM agent_threads t
         JOIN (SELECT thread_id, MAX(depth) AS depth FROM tree GROUP BY thread_id) below ON below.thread_id = t.thread_id
        ORDER BY below.depth DESC`,
      threadId,
      threadId,
    )
    .filter((row) => LIVE_STATUSES.has(row.status) || endedWaiting(row) || row.pending_input > 0)
    .map(({ pending_input: _pending, ...row }) => row);

const enrollStopMember = (db: OwnerDb, stopId: string, child: Pick<ThreadRow, "thread_id" | "parent_thread_id">, now: number): string => {
  const commandId = `${stopId}>${child.thread_id}`;
  db.run(
    `INSERT INTO agent_stop_members (stop_id, thread_id, parent_thread_id, command_id, state, detail, created_at)
     VALUES (?, ?, ?, ?, 'sent', NULL, ?) ON CONFLICT (stop_id, thread_id) DO NOTHING`,
    stopId,
    child.thread_id,
    child.parent_thread_id,
    commandId,
    now,
  );
  return commandId;
};

const sendMemberStop = async (
  ctx: OwnerContext,
  input: Omit<ControlInput, "kind">,
  child: ThreadRow,
  commandId: string,
): Promise<void> => {
  try {
    await controlAgent(ctx, {
      ...input,
      kind: "stop",
      commandId,
      thread: child,
      detail: { ...input.detail, under: input.thread.thread_id },
    });
  } catch (error) {
    ctx.db.run(
      "UPDATE agent_stop_members SET state = 'refused', detail = ? WHERE stop_id = ? AND thread_id = ?",
      error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500),
      input.commandId,
      child.thread_id,
    );
    logCommand(ctx, child.thread_id, "command_dropped", `command_dropped:${commandId}`, input.source, {
      commandId,
      command: "stop",
      reason: errorReason(error),
    });
  }
};

const stopTree = async (
  ctx: OwnerContext,
  input: Omit<ControlInput, "kind">,
): Promise<{ result: AgentControlResult }> => {
  ctx.db.run("DELETE FROM agent_stop_members WHERE created_at < ?", ctx.now - COMMAND_TTL_MS);
  ctx.db.run("DELETE FROM agent_stop_fences WHERE created_at < ?", ctx.now - COMMAND_TTL_MS);
  ctx.db.run(
    `INSERT INTO agent_stop_fences (stop_id, thread_id, created_at, closed_at) VALUES (?, ?, ?, NULL)
     ON CONFLICT (stop_id) DO UPDATE SET created_at = excluded.created_at, closed_at = NULL`,
    input.commandId,
    input.thread.thread_id,
    ctx.now,
  );
  try {
    const sent = new Set<string>();
    for (let pass = 0; pass < MAX_STOP_PASSES; pass += 1) {
      const fresh = stoppableDescendants(ctx.db, input.thread.thread_id).filter((child) => !sent.has(child.thread_id));
      const enrolled = ctx.db
        .all<ThreadRow>(
          `SELECT t.* FROM agent_stop_members m JOIN agent_threads t ON t.thread_id = m.thread_id
            WHERE m.stop_id = ? AND m.state = 'sent'
              AND NOT EXISTS (SELECT 1 FROM agent_commands c WHERE c.command_id = m.command_id)`,
          input.commandId,
        )
        .filter((child) => !sent.has(child.thread_id) && !fresh.some((row) => row.thread_id === child.thread_id));
      if (fresh.length === 0 && enrolled.length === 0) break;
      for (const child of [...fresh, ...enrolled]) {
        sent.add(child.thread_id);
        await sendMemberStop(ctx, input, child, enrollStopMember(ctx.db, input.commandId, child, ctx.now));
      }
    }
    const { result } = await controlAgent(ctx, { ...input, kind: "stop" });
    for (const child of stoppableDescendants(ctx.db, input.thread.thread_id)) {
      if (sent.has(child.thread_id)) continue;
      sent.add(child.thread_id);
      await sendMemberStop(ctx, input, child, enrollStopMember(ctx.db, input.commandId, child, ctx.now));
    }
    return { result };
  } finally {
    ctx.db.run("UPDATE agent_stop_fences SET closed_at = ? WHERE stop_id = ?", Date.now(), input.commandId);
  }
};

const stopAbove = (ctx: Pick<OwnerContext, "db" | "now">, parentThreadId: string | null | undefined): { stopId: string | null } | null => {
  if (!parentThreadId) return null;
  const seen = new Set<string>();
  for (let id: string | null = parentThreadId; id && !seen.has(id) && seen.size < 32; id = readThread(ctx.db, id)?.parent_thread_id ?? null) {
    seen.add(id);
    const open = ctx.db.one<{ stop_id: string }>(
      `SELECT stop_id FROM agent_stop_fences WHERE thread_id = ? AND closed_at IS NULL AND created_at >= ?
        ORDER BY created_at DESC LIMIT 1`,
      id,
      ctx.now - STOP_FENCE_MAX_MS,
    );
    if (open) return { stopId: open.stop_id };
  }
  const parent = readThread(ctx.db, parentThreadId);
  if (!parent || !stoppedByStop(parent)) return null;
  const stop = ctx.db.one<{ stop_id: string }>(
    `SELECT stop_id FROM (
       SELECT stop_id, created_at FROM agent_stop_fences WHERE thread_id = ?
       UNION ALL SELECT stop_id, created_at FROM agent_stop_members WHERE thread_id = ?
     ) ORDER BY created_at DESC LIMIT 1`,
    parentThreadId,
    parentThreadId,
  );
  return { stopId: stop?.stop_id ?? null };
};

const STOPPING_PARENT_TEXT = "The agent starting this one is being stopped, or was stopped, so nothing new starts under it.";

const assertNoStopAbove = (ctx: OwnerContext, parentThreadId: string | null | undefined): void => {
  if (stopAbove(ctx, parentThreadId)) {
    throw new RpcError("CONFLICT", STOPPING_PARENT_TEXT, { reason: "thread_not_running" });
  }
};

const enrollLateChild = (db: OwnerDb, jobs: OwnerJobs, child: ThreadRow, now: number): void => {
  const above = stopAbove({ db, now }, child.parent_thread_id);
  if (!above) return;
  const stopId = above.stopId ?? `stop:late-${child.thread_id}`.slice(0, 128);
  enrollStopMember(db, stopId, child, now);
  jobs.schedule(LATE_STOP_JOB, now, { stopId, threadId: child.thread_id }, { id: `late-stop:${child.thread_id}` });
  console.log(JSON.stringify({ event: "agent_late_child_enrolled", threadId: child.thread_id, stopId }));
};

const stopLateChild = async (ctx: OwnerContext, payload: unknown): Promise<void> => {
  const { stopId, threadId } = (payload ?? {}) as { stopId?: unknown; threadId?: unknown };
  if (typeof stopId !== "string" || typeof threadId !== "string") return;
  const member = ctx.db.one<{ command_id: string }>(
    "SELECT command_id FROM agent_stop_members WHERE stop_id = ? AND thread_id = ?",
    stopId,
    threadId,
  );
  const child = readThread(ctx.db, threadId);
  if (!member || !child || readCommand(ctx.db, member.command_id)) return;
  const sending = ctx.db.one<{ found: number }>(
    "SELECT 1 AS found FROM agent_stop_fences WHERE stop_id = ? AND closed_at IS NULL AND created_at >= ?",
    stopId,
    ctx.now - STOP_FENCE_MAX_MS,
  );
  if (sending) {
    ctx.jobs.schedule(LATE_STOP_JOB, ctx.now + LATE_STOP_RECHECK_MS, { stopId, threadId }, { id: `late-stop:${threadId}` });
    return;
  }
  const root = (child.parent_thread_id ? readThread(ctx.db, child.parent_thread_id) : null) ?? child;
  await sendMemberStop(
    ctx,
    {
      commandId: stopId,
      thread: root,
      ownerGeneration: child.owner_generation ?? (await ctx.host.snapshot()).ownerGeneration,
      text: "",
      source: "owner:late-stop",
      detail: { requester: "stop" },
    },
    child,
    member.command_id,
  );
};

const startedBy = (db: OwnerDbReader, thread: ThreadRow, ancestor: string): boolean => {
  const seen = new Set([thread.thread_id]);
  for (let id = thread.parent_thread_id; id && !seen.has(id) && seen.size < 32; id = readThread(db, id)?.parent_thread_id ?? null) {
    if (id === ancestor) return true;
    seen.add(id);
  }
  return false;
};

const stopAgent = async (ctx: OwnerContext, args: StopArgs): Promise<StopResult> => {
  if (!CONTROL_REQUEST_ID_PATTERN.test(args.controlRequestId)) {
    throw new RpcError("BAD_REQUEST", "That stop request could not be sent. Try again.");
  }
  const commandId = `stop:${args.controlRequestId}`;
  const replay = stopReplay(ctx.db, commandId) ?? stopReplay(ctx.db, `pause:${args.controlRequestId}`);
  if (replay) return replay;
  const requested = args.threadId.trim();
  await assertGeneration(ctx, args.ownerGeneration);
  enforceTaskRate(ctx, "stop", "Too many stop requests. Wait a moment and try again.");
  const thread = readConversationThread(ctx.db, args.conversationId, requested);
  if (!thread || (thread.owner_generation !== null && thread.owner_generation !== args.ownerGeneration)) {
    throw new RpcError(
      "NOT_FOUND",
      `No agent has the thread_id ${requested}. history.threads() lists who you can reach.`,
      { reason: "stop_target_not_found" },
    );
  }
  if (args.requesterThreadId && !startedBy(ctx.db, thread, args.requesterThreadId)) {
    throw new RpcError(
      "FORBIDDEN",
      `${requested} is not an agent you started. You can stop only agents you started, at any depth.`,
      { reason: "stop_target_not_started_by_requester" },
    );
  }
  const source = `${ctx.caller ? "client" : "cloud"}:${args.conversationId}`;
  const { result } = await stopTree(ctx, {
    commandId,
    thread,
    ownerGeneration: args.ownerGeneration,
    text: "",
    source,
    detail: { requester: args.requesterThreadId ?? args.conversationId },
  });
  if (result.outcome !== "not_running") {
    const requester = args.requesterThreadId ? readThread(ctx.db, args.requesterThreadId) : null;
    await wakeWaitingStarter(ctx, readThread(ctx.db, thread.thread_id) ?? thread, {
      commandId,
      ownerGeneration: args.ownerGeneration,
      source,
      from: args.requesterThreadId
        ? { threadId: args.requesterThreadId, label: requester?.description || "An agent" }
        : { threadId: args.conversationId, label: "Stella" },
    });
  }
  return withBelow(stopResult(result), stopsBelow(ctx.db, commandId));
};

const stopResult = (result: AgentControlResult): StopResult => ({
  threadId: result.threadId,
  outcome: result.outcome === "held" || result.outcome === "not_running" ? result.outcome : "stopped",
  where: result.where ?? "in Stella's cloud",
  ...(result.note ? { note: result.note } : {}),
  ...(result.descendants?.length ? { descendants: result.descendants } : {}),
  ...(result.missed?.length ? { missed: result.missed } : {}),
});

const withBelow = (head: StopResult, below: Pick<StopResult, "descendants" | "missed">): StopResult => {
  const descendants = [...(head.descendants ?? []), ...(below.descendants ?? [])];
  const missed = [...(head.missed ?? []), ...(below.missed ?? [])];
  const { descendants: _descendants, missed: _missed, ...rest } = head;
  return { ...rest, ...(descendants.length ? { descendants } : {}), ...(missed.length ? { missed } : {}) };
};

const stopsBelow = (db: OwnerDbReader, commandId: string): Pick<StopResult, "descendants" | "missed"> => {
  const members = db.all<{
    thread_id: string;
    state: string;
    detail: string | null;
    command_state: CommandRow["state"] | null;
    result_json: string | null;
  }>(
    `SELECT m.thread_id, m.state, m.detail, c.state AS command_state, c.result_json
       FROM agent_stop_members m
       LEFT JOIN agent_commands c ON c.command_id = m.command_id AND c.kind = 'stop' AND c.thread_id = m.thread_id
      WHERE m.stop_id = ?
      ORDER BY m.created_at, m.thread_id`,
    commandId,
  );
  const descendants: NonNullable<StopResult["descendants"]> = [];
  const missed: NonNullable<StopResult["missed"]> = [];
  for (const member of members) {
    const recorded = member.result_json ? stopResult(JSON.parse(member.result_json) as AgentControlResult) : undefined;
    const where = recorded?.where ?? "in Stella's cloud";
    switch (member.command_state) {
      case null:
        missed.push(
          member.state === "refused"
            ? { threadId: member.thread_id, sent: "refused", ...(member.detail ? { detail: member.detail } : {}) }
            : { threadId: member.thread_id, sent: "pending" },
        );
        break;
      case "superseded":
        missed.push({ threadId: member.thread_id, sent: "superseded" });
        break;
      case "failed":
      case "dropped":
        missed.push({ threadId: member.thread_id, sent: "refused" });
        break;
      case "delivered":
        descendants.push({ threadId: member.thread_id, outcome: recorded?.outcome === "not_running" ? "not_running" : "stopped", where });
        break;
      case "pending":
      case "offered":
        descendants.push({ threadId: member.thread_id, outcome: recorded?.outcome === "stopped" ? "stopped" : "held", where });
        break;
    }
    if (member.command_state === "delivered" || member.command_state === "pending" || member.command_state === "offered") {
      descendants.push(...(recorded?.descendants ?? []));
      missed.push(...(recorded?.missed ?? []));
    }
  }
  const known = new Set(members.map((member) => member.thread_id));
  const droppedBefore = db.all<{ thread_id: string; detail: string | null }>(
    "SELECT thread_id, detail FROM agent_workflow_events WHERE event_key > ? AND event_key < ? AND kind = 'command_dropped'",
    `command_dropped:${commandId}>`,
    `command_dropped:${commandId}?`,
  );
  for (const row of droppedBefore) {
    if (known.has(row.thread_id)) continue;
    const detail = row.detail ? (JSON.parse(row.detail) as { command?: unknown; commandId?: unknown }) : {};
    if (detail.command !== "stop" || detail.commandId !== `${commandId}>${row.thread_id}`) continue;
    known.add(row.thread_id);
    missed.push({ threadId: row.thread_id, sent: "refused" });
  }
  return { ...(descendants.length ? { descendants } : {}), ...(missed.length ? { missed } : {}) };
};

const stopReplay = (db: OwnerDbReader, commandId: string): StopResult | null => {
  const command = readCommand(db, commandId);
  if (command?.result_json && command.state !== "failed") {
    return withBelow(stopResult(JSON.parse(command.result_json) as AgentControlResult), stopsBelow(db, commandId));
  }
  const receipt = db.one<{ result_json: string }>(
    "SELECT result_json FROM agent_cancel_receipts WHERE cancel_request_id = ?",
    commandId,
  );
  return receipt ? readAgentStopResult(JSON.parse(receipt.result_json) as StopResult) : null;
};

const conversationControls = (
  thread: ThreadRow,
  args: { ownerGeneration: string; conversationId: string },
): boolean =>
  thread.owner_generation === args.ownerGeneration &&
  (thread.conversation_id === args.conversationId || thread.origin_conversation_id === args.conversationId);

export const AGENT_HOSTED_TURNS_MIGRATION = {
  id: "agent-threads.17-hosted-turns",
  statements: [
    `CREATE TABLE agent_hosted_turns (
       thread_id TEXT NOT NULL,
       device_id TEXT NOT NULL,
       device_attempt INTEGER NOT NULL,
       attempt_generation INTEGER,
       created_at INTEGER NOT NULL,
       PRIMARY KEY (thread_id, device_id, device_attempt)
     )`,
    "CREATE INDEX agent_hosted_turns_attempt ON agent_hosted_turns (thread_id, attempt_generation)",
  ],
};

type HostedTurnRow = {
  thread_id: string;
  device_id: string;
  device_attempt: number;
  attempt_generation: number | null;
  created_at: number;
};

const hostedThread = (
  db: OwnerDbReader,
  args: { threadId: string; originDeviceId: string; ownerGeneration: string },
): ThreadRow | null => {
  const row = readThread(db, args.threadId);
  return row?.executor_device_id &&
    row.owner_generation === args.ownerGeneration &&
    resolveCurrentDeviceId(db, row.executor_device_id) === resolveCurrentDeviceId(db, args.originDeviceId)
    ? row
    : null;
};

const readHostedTurn = (db: OwnerDbReader, threadId: string, deviceId: string, deviceAttempt: number): HostedTurnRow | null =>
  db.one<HostedTurnRow>(
    "SELECT * FROM agent_hosted_turns WHERE thread_id = ? AND device_id = ? AND device_attempt = ?",
    threadId,
    deviceId,
    deviceAttempt,
  );

const bindHostedTurn = (
  db: OwnerDb,
  args: { threadId: string; deviceId: string; deviceAttempt: number; attemptGeneration: number | null; now: number },
): void => {
  db.run(
    `INSERT INTO agent_hosted_turns (thread_id, device_id, device_attempt, attempt_generation, created_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (thread_id, device_id, device_attempt) DO UPDATE SET attempt_generation = excluded.attempt_generation`,
    args.threadId,
    args.deviceId,
    args.deviceAttempt,
    args.attemptGeneration,
    args.now,
  );
};

export const hostedAttemptRunning = (db: OwnerDbReader, thread: ThreadRow): boolean =>
  ACTIVE_STATUSES.has(thread.status) &&
  db.one<{ found: number }>(
    "SELECT 1 AS found FROM agent_hosted_turns WHERE thread_id = ? AND attempt_generation = ? LIMIT 1",
    thread.thread_id,
    thread.attempt_generation,
  ) !== null;

const beginHostedAttempt = (
  ctx: OwnerContext,
  thread: ThreadRow,
  deviceId: string,
  deviceAttempt: number,
  detail: Record<string, unknown> = {},
): ThreadRow => {
  const turnId = crypto.randomUUID();
  return recordAgentChange(
    ctx.db,
    {
      threadId: thread.thread_id,
      turnId,
      kind: startedKind,
      source: `device:${deviceId}`,
      detail: { executor: "hosted", deviceAttempt, ...detail },
      now: ctx.now,
    },
    () => {
      ctx.db.run(
        `UPDATE agent_threads SET status = 'running', attempt_generation = ?, origin_delivery_ack_at = NULL,
           result_json = NULL, error_message = NULL, updated_at = ?
         WHERE thread_id = ?`,
        thread.attempt_generation + 1,
        ctx.now,
        thread.thread_id,
      );
      ctx.db.run(
        `INSERT INTO agent_turns
           (turn_id, thread_id, conversation_id, owner_generation, attempt_generation, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'running', ?, ?)`,
        turnId,
        thread.thread_id,
        thread.conversation_id,
        thread.owner_generation,
        thread.attempt_generation + 1,
        ctx.now,
        ctx.now,
      );
      freezeTurnCut(ctx.db, { turnId, threadId: thread.thread_id, attempt: thread.attempt_generation + 1 });
      bindHostedTurn(ctx.db, {
        threadId: thread.thread_id,
        deviceId,
        deviceAttempt,
        attemptGeneration: thread.attempt_generation + 1,
        now: ctx.now,
      });
      return readThread(ctx.db, thread.thread_id)!;
    },
  );
};

const finishesWait = (
  row: ThreadRow,
  args: { status: string; finished?: true | undefined; waitingFor?: string | undefined },
  result: string | undefined,
): boolean => endedWaiting(row) && args.status === "completed" && args.finished === true && result === undefined && !args.waitingFor;

const settleWaitFinished = async (
  ctx: OwnerContext,
  row: ThreadRow,
  source: string,
): Promise<{ updated: boolean; status: string }> => {
  recordAgentChange(
    ctx.db,
    {
      threadId: row.thread_id,
      kind: endedKind,
      outcome: "completed",
      source,
      detail: { finishedAgain: true, wasWaiting: resultWaitingFor(row.result_json) ?? true },
      now: ctx.now,
    },
    () =>
      ctx.db.run(
        `UPDATE agent_threads SET result_json = ?, updated_at = ?
          WHERE thread_id = ? AND attempt_generation = ? AND status = 'completed'`,
        finishedAgainResultJson(),
        ctx.now,
        row.thread_id,
        row.attempt_generation,
      ),
  );
  const now = readThread(ctx.db, row.thread_id);
  if (now && now.attempt_generation === row.attempt_generation && !endedWaiting(now)) {
    await postAgentLifecycleCard(ctx, now, { kind: "completed", text: null });
    return { updated: true, status: now.status };
  }
  return { updated: false, status: now?.status ?? row.status };
};

const endHostedAttempt = async (
  ctx: OwnerContext,
  thread: ThreadRow,
  deviceId: string,
  ended: { status: TerminalStatus; result?: string; error: string | null; waitingFor?: string; wakers?: string[]; done?: true; finished?: true },
): Promise<{ updated: boolean; status: string }> => {
  recordAgentChange(
    ctx.db,
    {
      threadId: thread.thread_id,
      kind: endedKind,
      outcome: ended.status,
      source: `device:${deviceId}`,
      detail: { executor: "hosted", ...(ended.waitingFor ? { waitingFor: ended.waitingFor } : {}) },
      now: ctx.now,
    },
    () => {
      ctx.db.run(
        `UPDATE agent_threads SET status = ?, result_json = ?, error_message = ?, origin_delivery_ack_at = NULL, updated_at = ?
          WHERE thread_id = ? AND attempt_generation = ?`,
        ended.status,
        ended.status === "completed" ? completedResultJson(ended) : ended.result !== undefined ? JSON.stringify({ finalText: ended.result }) : null,
        ended.error,
        ctx.now,
        thread.thread_id,
        thread.attempt_generation,
      );
      ctx.db.run(
        "UPDATE agent_turns SET status = ?, updated_at = ? WHERE thread_id = ? AND attempt_generation = ? AND status = 'running'",
        ended.status,
        ctx.now,
        thread.thread_id,
        thread.attempt_generation,
      );
    },
  );
  const row = readThread(ctx.db, thread.thread_id)!;
  await postAgentLifecycleCard(
    ctx,
    row,
    ended.waitingFor
      ? { kind: "waiting", waitingFor: ended.waitingFor }
      : { kind: ended.status, text: ended.status === "completed" ? ended.result : ended.error },
  );
  return { updated: true, status: ended.status };
};

const recordHostedTurnIgnored = (
  ctx: OwnerContext,
  thread: ThreadRow,
  deviceId: string,
  deviceAttempt: number,
  reason: "stopped" | "duplicate",
): void => {
  appendAgentEvent(ctx.db, {
    key: `hosted_turn_ignored:${thread.thread_id}:${deviceId}:${deviceAttempt}`,
    kind: "terminal_ignored",
    source: `device:${deviceId}`,
    threadId: thread.thread_id,
    conversationId: thread.conversation_id,
    attemptGeneration: thread.attempt_generation,
    status: thread.status,
    detail: { executor: "hosted", deviceAttempt, reason },
    createdAt: ctx.now,
  });
};

const startHostedTurn = (
  ctx: OwnerContext,
  thread: ThreadRow,
  args: AgentThreadCalls["computerThreads.start"]["args"],
): { threadId: string } => {
  const deviceId = resolveCurrentDeviceId(ctx.db, args.originDeviceId);
  if (readHostedTurn(ctx.db, thread.thread_id, deviceId, args.attemptGeneration)) return { threadId: thread.thread_id };
  if (stoppedByStop(thread)) {
    recordHostedTurnIgnored(ctx, thread, deviceId, args.attemptGeneration, "stopped");
    throw rejectStart("attempt_stale", "That agent was stopped; its computer runs nothing more of it until it is resumed.");
  }
  if (ACTIVE_STATUSES.has(thread.status) || thread.status === "waiting_for_user") {
    bindHostedTurn(ctx.db, {
      threadId: thread.thread_id,
      deviceId,
      deviceAttempt: args.attemptGeneration,
      attemptGeneration: null,
      now: ctx.now,
    });
    return { threadId: thread.thread_id };
  }
  beginHostedAttempt(ctx, thread, deviceId, args.attemptGeneration);
  return { threadId: thread.thread_id };
};

const completeHostedTurn = async (
  ctx: OwnerContext,
  thread: ThreadRow,
  args: AgentThreadCalls["computerThreads.complete"]["args"],
): Promise<AgentThreadCalls["computerThreads.complete"]["result"]> => {
  const deviceId = resolveCurrentDeviceId(ctx.db, args.originDeviceId);
  const result = args.result?.trim() ? args.result : undefined;
  const status = agentThreadTerminalStatus(args.status);
  const error = status === "completed" ? null : endedError({ status: args.status, errorMessage: args.error ?? null });
  const waitingFor = status === "completed" ? args.waitingFor?.trim().slice(0, WAITING_FOR_MAX_CHARS) || undefined : undefined;
  const ended = {
    status,
    ...(result !== undefined ? { result } : {}),
    error,
    ...(waitingFor ? { waitingFor, ...(args.wakers ? { wakers: args.wakers } : {}) } : args.done ? { done: true as const } : {}),
    ...(!waitingFor && args.finished ? { finished: true as const } : {}),
  };
  const mapped = readHostedTurn(ctx.db, thread.thread_id, deviceId, args.attemptGeneration);
  if (mapped?.attempt_generation === thread.attempt_generation && ACTIVE_STATUSES.has(thread.status)) {
    return await endHostedAttempt(ctx, thread, deviceId, ended);
  }
  if (mapped?.attempt_generation === thread.attempt_generation && finishesWait(thread, args, result)) {
    return await settleWaitFinished(ctx, thread, `device:${deviceId}`);
  }
  if (ACTIVE_STATUSES.has(thread.status) || thread.status === "waiting_for_user") {
    if (hostedAttemptRunning(ctx.db, thread)) {
      bindHostedTurn(ctx.db, {
        threadId: thread.thread_id,
        deviceId,
        deviceAttempt: args.attemptGeneration,
        attemptGeneration: thread.attempt_generation,
        now: ctx.now,
      });
      return await endHostedAttempt(ctx, thread, deviceId, ended);
    }
    throw new RpcError("CONFLICT", `${thread.thread_id} has a run whose end has not arrived yet; try again.`, {
      retryable: true,
      reason: "thread_busy",
    });
  }
  if (status === "canceled") return { updated: false, status: thread.status };
  if (stoppedByStop(thread)) {
    recordHostedTurnIgnored(ctx, thread, deviceId, args.attemptGeneration, "stopped");
    return { updated: false, status: thread.status };
  }
  if (
    thread.status === status &&
    resultTextOf(thread.result_json) === (result?.trim() ?? "") &&
    (mapped !== null || resultTextOf(thread.result_json) !== "")
  ) {
    bindHostedTurn(ctx.db, {
      threadId: thread.thread_id,
      deviceId,
      deviceAttempt: args.attemptGeneration,
      attemptGeneration: thread.attempt_generation,
      now: ctx.now,
    });
    recordHostedTurnIgnored(ctx, thread, deviceId, args.attemptGeneration, "duplicate");
    return { updated: false, status: thread.status };
  }
  const opened = beginHostedAttempt(ctx, thread, deviceId, args.attemptGeneration, mapped ? {} : { startMissing: true });
  return await endHostedAttempt(ctx, opened, deviceId, ended);
};

const cancelHostedTurn = async (
  ctx: OwnerContext,
  thread: ThreadRow,
  args: AgentThreadCalls["computerThreads.cancel"]["args"],
): Promise<AgentThreadCalls["computerThreads.cancel"]["result"]> => {
  const deviceId = resolveCurrentDeviceId(ctx.db, args.originDeviceId);
  const mapped = readHostedTurn(ctx.db, thread.thread_id, deviceId, args.attemptGeneration);
  if (mapped?.attempt_generation !== thread.attempt_generation || !ACTIVE_STATUSES.has(thread.status)) {
    return { canceled: false, status: thread.status };
  }
  const reason = args.reason?.trim() || "Canceled on this computer.";
  await endHostedAttempt(ctx, thread, deviceId, { status: "canceled", error: endedError({ status: "canceled", errorMessage: reason }) });
  return { canceled: true, status: "canceled" };
};

const rejectStart = (reason: string, message: string): RpcError =>
  new RpcError("CONFLICT", message, { reason });

const unheardStop = (db: OwnerDbReader, threadId: string, deviceId: string): CommandRow | null =>
  db.one<CommandRow>(
    `SELECT * FROM agent_commands
      WHERE thread_id = ? AND kind = 'stop' AND state = 'pending' AND device_id = ?
      ORDER BY created_at DESC LIMIT 1`,
    threadId,
    resolveCurrentDeviceId(db, deviceId),
  );

const fencedAttempt = (db: OwnerDbReader, threadId: string, attemptGeneration: number): boolean =>
  db.one<{ found: number }>(
    "SELECT 1 AS found FROM agent_events WHERE event_key = ?",
    `turn_fenced:${threadId}:${attemptGeneration}:start`,
  ) !== null;

const fenceTurn = async (
  ctx: OwnerContext,
  thread: ThreadRow,
  at: "start" | "end",
  args: { originDeviceId: string; attemptGeneration: number; status?: string; text?: string },
  stop: CommandRow | null,
): Promise<void> => {
  appendAgentEvent(ctx.db, {
    key: `turn_fenced:${thread.thread_id}:${args.attemptGeneration}:${at}`,
    kind: "terminal_ignored",
    source: `device:${args.originDeviceId}`,
    threadId: thread.thread_id,
    conversationId: thread.conversation_id,
    attemptGeneration: args.attemptGeneration,
    status: thread.status,
    detail: {
      reason: "stop_unheard",
      at,
      ...(stop ? { commandId: stop.command_id } : {}),
      ...(args.status ? { outcome: args.status } : {}),
      ...(args.text?.trim() ? { text: args.text.slice(0, 2_000) } : {}),
    },
    createdAt: ctx.now,
  });
  if (stop && thread.status === "running") {
    await markLocalThreadStopped(ctx, thread, `device:${args.originDeviceId}`, stop.command_id);
  }
};

const startComputerThread = async (
  ctx: OwnerContext,
  args: AgentThreadCalls["computerThreads.start"]["args"],
): Promise<{ threadId: string }> => {
  await assertGeneration(ctx, args.ownerGeneration);
  const conversation = ctx.db.one<{ conversation_id: string }>(
    "SELECT conversation_id FROM conversations WHERE conversation_id = ? AND deleted_at IS NULL",
    args.conversationId,
  );
  if (!conversation) throw rejectStart("conversation_not_found", "That conversation no longer exists.");
  const hosted = hostedThread(ctx.db, args);
  if (hosted) return startHostedTurn(ctx, hosted, args);
  const existing = readThread(ctx.db, args.threadId);
  if (existing) {
    if (
      existing.placement !== "computer" ||
      existing.executor_device_id !== null ||
      existing.conversation_id !== args.conversationId ||
      existing.origin_device_id !== args.originDeviceId ||
      existing.owner_generation !== args.ownerGeneration
    ) {
      throw rejectStart("thread_identity_conflict", "That agent id belongs to a different agent.");
    }
    markScheduled(ctx.db, existing.thread_id, args.scheduled);
    if (args.attemptGeneration === existing.attempt_generation) {
      if (existing.description !== args.description || existing.agent_type !== args.agentType) {
        throw rejectStart("attempt_replay_conflict", "That agent attempt was already started differently.");
      }
      return { threadId: existing.thread_id };
    }
    if (args.attemptGeneration < existing.attempt_generation) {
      throw rejectStart("attempt_stale", "A newer attempt of this agent already started.");
    }
    const stop = unheardStop(ctx.db, existing.thread_id, args.originDeviceId);
    if (stop) {
      await fenceTurn(ctx, existing, "start", args, stop);
      throw rejectStart("attempt_stale", "This agent was stopped while this computer was away; its stop is on its way here.");
    }
    const resumedFromStop = stoppedByStop(existing);
    recordAgentChange(
      ctx.db,
      {
        threadId: existing.thread_id,
        kind: startedKind,
        source: `device:${args.originDeviceId}`,
        detail: { executor: "local" },
        now: ctx.now,
      },
      () =>
        ctx.db.run(
          `UPDATE agent_threads SET status = 'running', attempt_generation = ?, description = ?, agent_type = ?,
             origin_delivery_ack_at = NULL, result_json = NULL, error_message = NULL, updated_at = ?
           WHERE thread_id = ?`,
          args.attemptGeneration,
          args.description,
          args.agentType,
          ctx.now,
          existing.thread_id,
        ),
    );
    await postAgentLifecycleCard(ctx, readThread(ctx.db, existing.thread_id)!, { kind: "started" });
    if (resumedFromStop) releaseInputsAfterStop(ctx, existing.thread_id, `device-resume:${existing.thread_id}:${args.attemptGeneration}`);
    return { threadId: existing.thread_id };
  }
  if (args.attemptGeneration !== 1) {
    throw rejectStart("initial_attempt_invalid", "A new agent starts at attempt 1.");
  }
  if (stopAbove(ctx, args.parentThreadId)) {
    throw rejectStart("attempt_stale", STOPPING_PARENT_TEXT);
  }
  recordAgentChange(
    ctx.db,
    {
      threadId: args.threadId,
      kind: "spawned",
      key: `spawned:${args.threadId}`,
      source: `device:${args.originDeviceId}`,
      detail: { executor: "local" },
      now: ctx.now,
    },
    () =>
      ctx.db.run(
        `INSERT INTO agent_threads
           (thread_id, conversation_id, owner_generation, parent_thread_id, origin_device_id, origin_conversation_id,
            description, placement, agent_type, attempt_generation, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'computer', ?, 1, 'running', ?, ?)`,
        args.threadId,
        args.conversationId,
        args.ownerGeneration,
        args.parentThreadId ?? null,
        args.originDeviceId,
        args.conversationId,
        args.description,
        args.agentType,
        ctx.now,
        ctx.now,
      ),
  );
  markScheduled(ctx.db, args.threadId, args.scheduled);
  await postAgentLifecycleCard(ctx, readThread(ctx.db, args.threadId)!, { kind: "started" });
  return { threadId: args.threadId };
};

const readComputerThread = (
  db: OwnerDbReader,
  args: { threadId: string; originDeviceId: string; ownerGeneration: string },
): ThreadRow | null => {
  const row = readThread(db, args.threadId);
  return row &&
    row.placement === "computer" &&
    row.executor_device_id === null &&
    row.origin_device_id === args.originDeviceId &&
    row.owner_generation === args.ownerGeneration
    ? row
    : null;
};

const completeComputerThread = async (
  ctx: OwnerContext,
  args: AgentThreadCalls["computerThreads.complete"]["args"],
): Promise<AgentThreadCalls["computerThreads.complete"]["result"]> => {
  await assertGeneration(ctx, args.ownerGeneration);
  const guard = `turn_fenced:${args.threadId}:${args.attemptGeneration}:start`;
  const archived = await coldReceipts(ctx, [guard]);
  const known = readComputerThread(ctx.db, args);
  if (!known) {
    const hosted = hostedThread(ctx.db, args);
    if (hosted) return await completeHostedTurn(ctx, hosted, args);
    throw new RpcError("NOT_FOUND", "That agent no longer exists.");
  }
  const result = args.result?.trim() ? args.result : undefined;
  const stop = unheardStop(ctx.db, known.thread_id, args.originDeviceId);
  if (
    (stop && args.attemptGeneration >= known.attempt_generation) ||
    archived.has(guard) || fencedAttempt(ctx.db, known.thread_id, args.attemptGeneration) ||
    (args.attemptGeneration > known.attempt_generation && stoppedByStop(known))
  ) {
    await fenceTurn(ctx, known, "end", { ...args, text: result ?? args.error }, stop);
    return { updated: false, status: readThread(ctx.db, known.thread_id)?.status ?? known.status };
  }
  if (args.attemptGeneration > known.attempt_generation) {
    const resumedFromStop = stoppedByStop(known);
    recordAgentChange(
      ctx.db,
      {
        threadId: known.thread_id,
        kind: startedKind,
        source: `device:${args.originDeviceId}`,
        detail: { executor: "local", startMissing: true },
        now: ctx.now,
      },
      () =>
        ctx.db.run(
          `UPDATE agent_threads SET status = 'running', attempt_generation = ?, origin_delivery_ack_at = NULL,
             result_json = NULL, error_message = NULL, updated_at = ?
           WHERE thread_id = ? AND attempt_generation < ?`,
          args.attemptGeneration,
          ctx.now,
          known.thread_id,
          args.attemptGeneration,
        ),
    );
    if (resumedFromStop) releaseInputsAfterStop(ctx, known.thread_id, `device-resume:${known.thread_id}:${args.attemptGeneration}`);
  }
  const row = readComputerThread(ctx.db, args) ?? known;
  if (
    row.attempt_generation === args.attemptGeneration &&
    endedWaiting(row) &&
    args.status === "canceled" &&
    isAgentStopReason(args.error ?? null)
  ) {
    await markEndedWaitingStopped(ctx, row, `device:${args.originDeviceId}`, `device-stop:${row.thread_id}:${row.attempt_generation}`);
    const now = readThread(ctx.db, row.thread_id);
    return { updated: now?.status === "canceled", status: now?.status ?? row.status };
  }
  if (row.attempt_generation === args.attemptGeneration && finishesWait(row, args, result)) {
    return await settleWaitFinished(ctx, row, `device:${args.originDeviceId}`);
  }
  const late =
    row.attempt_generation === args.attemptGeneration &&
    row.status === "canceled" &&
    row.error_message === INTERRUPTED_AGENT_REASON &&
    args.status !== "canceled";
  if (!late && (row.attempt_generation !== args.attemptGeneration || row.status !== "running")) {
    if (args.attemptGeneration < row.attempt_generation && args.status === "completed") {
      if (args.waitingFor === undefined && result !== undefined && !isPlaceholderAgentResult(JSON.stringify({ finalText: result }))) {
        fileEarlierAttemptReport(ctx.db, row.thread_id, args.attemptGeneration, result, ctx.now);
      }
      return { updated: false, status: row.status };
    }
    if (
      row.attempt_generation === args.attemptGeneration &&
      row.status === "completed" &&
      args.status === "completed" &&
      result !== undefined &&
      !isPlaceholderAgentResult(JSON.stringify({ finalText: result })) &&
      isPlaceholderAgentResult(row.result_json)
    ) {
      return upgradePlaceholderResult(ctx, row, result, args.originDeviceId);
    }
    if (
      row.attempt_generation === args.attemptGeneration &&
      row.status !== "running" &&
      args.status === "completed" &&
      result !== undefined &&
      result.trim() !== resultTextOf(row.result_json)
    ) {
      appendAgentEvent(ctx.db, {
        key: `turn_end_dropped:${row.thread_id}:${args.attemptGeneration}:${(await sha256Hex(result)).slice(0, 16)}`,
        kind: "terminal_ignored",
        source: `device:${args.originDeviceId}`,
        threadId: row.thread_id,
        conversationId: row.conversation_id,
        attemptGeneration: args.attemptGeneration,
        status: row.status,
        detail: { reason: "attempt_already_ended", text: result.slice(0, 2_000) },
        createdAt: ctx.now,
      });
    }
    return { updated: false, status: row.status };
  }
  const status = agentThreadTerminalStatus(args.status);
  const error = status === "completed" ? null : endedError({ status: args.status, errorMessage: args.error ?? null });
  const waitingFor = status === "completed" ? args.waitingFor?.trim().slice(0, WAITING_FOR_MAX_CHARS) || undefined : undefined;
  recordAgentChange(
    ctx.db,
    {
      threadId: row.thread_id,
      kind: endedKind,
      outcome: status,
      source: `device:${args.originDeviceId}`,
      ...(waitingFor ? { detail: { waitingFor } } : {}),
      now: ctx.now,
    },
    () =>
      ctx.db.run(
        `UPDATE agent_threads SET status = ?, result_json = ?, error_message = ?, updated_at = ?
          WHERE thread_id = ?`,
        status,
        status === "completed"
          ? completedResultJson({ result, waitingFor, wakers: args.wakers, done: args.done, finished: args.finished })
          : result !== undefined
            ? JSON.stringify({ finalText: result })
            : null,
        error,
        ctx.now,
        row.thread_id,
      ),
  );
  await postAgentLifecycleCard(
    ctx,
    row,
    waitingFor ? { kind: "waiting", waitingFor } : { kind: status, text: status === "completed" ? result : error },
  );
  if (late) fileLateOutcome(ctx, row.thread_id);
  return { updated: true, status };
};

const upgradePlaceholderResult = (
  ctx: OwnerContext,
  row: ThreadRow,
  result: string,
  originDeviceId: string,
): { updated: boolean; status: string } => {
  const resultJson = JSON.stringify({ finalText: result });
  recordAgentChange(
    ctx.db,
    {
      threadId: row.thread_id,
      kind: "result_replaced",
      key: `result_replaced:${row.thread_id}:${row.attempt_generation}`,
      source: `device:${originDeviceId}`,
      now: ctx.now,
    },
    () => {
      ctx.db.run(
        "UPDATE agent_threads SET result_json = ? WHERE thread_id = ? AND attempt_generation = ?",
        resultJson,
        row.thread_id,
        row.attempt_generation,
      );
      ctx.db.run(
        `UPDATE agent_report_outbox SET text = ?, updated_at = ?
          WHERE report_id = ? AND kind = 'report' AND state IN ('pending', 'offered')`,
        boundReportText(result, row.thread_id),
        ctx.now,
        agentReportId(row.thread_id, row.attempt_generation),
      );
    },
  );
  return { updated: true, status: row.status };
};

const cancelComputerThread = async (
  ctx: OwnerContext,
  args: AgentThreadCalls["computerThreads.cancel"]["args"],
): Promise<AgentThreadCalls["computerThreads.cancel"]["result"]> => {
  await assertGeneration(ctx, args.ownerGeneration);
  const row = readComputerThread(ctx.db, args);
  if (!row) {
    const hosted = hostedThread(ctx.db, args);
    if (hosted) return await cancelHostedTurn(ctx, hosted, args);
    throw new RpcError("NOT_FOUND", "That agent no longer exists.");
  }
  if (row.attempt_generation !== args.attemptGeneration) return { canceled: false, status: row.status };
  if (row.status !== "running") return { canceled: true, status: row.status };
  const reason = args.reason?.trim() || "Canceled on this computer.";
  const status = agentThreadTerminalStatus("canceled");
  recordAgentChange(
    ctx.db,
    { threadId: row.thread_id, kind: endedKind, outcome: status, source: `device:${args.originDeviceId}`, now: ctx.now },
    () =>
      ctx.db.run(
        "UPDATE agent_threads SET status = ?, error_message = ?, updated_at = ? WHERE thread_id = ?",
        status,
        endedError({ status, errorMessage: reason }),
        ctx.now,
        row.thread_id,
      ),
  );
  await postAgentLifecycleCard(ctx, row, { kind: status, text: reason });
  return { canceled: true, status };
};

const computerRecord = (row: ThreadRow): ComputerThreadRecord => {
  let result: string | null = null;
  if (row.result_json) {
    try {
      const parsed = JSON.parse(row.result_json) as { finalText?: unknown };
      result = typeof parsed.finalText === "string" ? parsed.finalText : null;
    } catch {
      result = null;
    }
  }
  return {
    threadId: row.thread_id,
    status:
      row.status === "failed"
        ? "error"
        : row.status === "completed" || row.status === "canceled"
          ? row.status
          : "running",
    description: row.description,
    attemptGeneration: row.attempt_generation,
    startedAt: row.created_at,
    completedAt: row.status === "running" ? null : row.updated_at,
    result,
    error: row.error_message,
    ...(agentStatusOf(row.status) ? { agentStatus: agentStatusOf(row.status)! } : {}),
  };
};

export type AgentThreadEvent =
  | TurnStartedEvent
  | TurnEventEvent
  | ThreadSpawnedEvent
  | ThreadIdleEvent
  | ThreadCompletedEvent;

export const USAGE_LIMIT_AGENT_JOB = "agentThreads.usageLimitResume";
export const USAGE_LIMIT_CONVERSATION_JOB = "agentThreads.usageLimitResumeConversation";
const USAGE_LIMIT_UNKNOWN_RESET_HOLD_MS = 30 * 60_000;
const USAGE_LIMIT_RESET_MARGIN_MS = 30_000;
const USAGE_LIMIT_HOLD_PREFIX = "Waiting for the Claude usage limit to reset";
const USAGE_LIMIT_MONTHLY_HOLD_MS = 3 * 24 * 60 * 60_000;
const USAGE_LIMIT_RESUME_RETRY_MS = 10 * 60_000;
const USAGE_LIMIT_RESUME_GIVE_UP_MS = 6 * 60 * 60_000;
const USAGE_LIMIT_CONVERSATION_MAX_ATTEMPTS = 10;

const USAGE_LIMIT_MIN_HOLD_MS = 5 * 60_000;
const USAGE_LIMIT_MAX_MIN_HOLD_MS = 2 * 60 * 60_000;
const USAGE_LIMIT_BACKOFF_WINDOW_MS = 24 * 60 * 60_000;

const usageLimitResumeAt = (
  db: OwnerDb,
  holdKey: string,
  limit: ClaudeUsageLimit,
  now: number,
): number => {
  const previous = db.one<{ holds: number; last_hold_at: number }>(
    "SELECT holds, last_hold_at FROM usage_limit_backoff WHERE hold_key = ?",
    holdKey,
  );
  const holds =
    previous && now - previous.last_hold_at < USAGE_LIMIT_BACKOFF_WINDOW_MS ? previous.holds + 1 : 1;
  db.run(
    `INSERT INTO usage_limit_backoff (hold_key, holds, last_hold_at) VALUES (?, ?, ?)
     ON CONFLICT (hold_key) DO UPDATE SET holds = excluded.holds, last_hold_at = excluded.last_hold_at`,
    holdKey,
    holds,
    now,
  );
  db.run("DELETE FROM usage_limit_backoff WHERE last_hold_at < ?", now - USAGE_LIMIT_BACKOFF_WINDOW_MS);
  const minHold = Math.min(USAGE_LIMIT_MAX_MIN_HOLD_MS, USAGE_LIMIT_MIN_HOLD_MS * 2 ** (holds - 1));
  const named =
    limit.resetsAt !== undefined
      ? Math.max(now, limit.resetsAt) + USAGE_LIMIT_RESET_MARGIN_MS
      : now + USAGE_LIMIT_UNKNOWN_RESET_HOLD_MS;
  return Math.max(now + minHold, named);
};

/**
 * Helpers held for a usage limit come back one by one, so a whole fleet does not load its workspaces in the same
 * second: the first few at once, then one every USAGE_LIMIT_PACE_MS. Each one's turn is its own job's `run_at`
 * (`paced` in the payload), so the order survives a restart. The end of the line is a row in usage_limit_backoff.
 */
const USAGE_LIMIT_PACE_MS = 2_000;
const USAGE_LIMIT_AT_ONCE = 4;
const USAGE_LIMIT_PACE_KEY = "pace";

type HeldAgentJob = { threadId: string; attemptGeneration: number; rotate?: boolean; paced?: boolean };

const heldAgentJobId = (threadId: string) => `usage-limit:agent:${threadId}`;

/** When a held agent whose time has come may start: now for the first few, else the end of the line. */
const takeUsageLimitTurn = (db: OwnerDb, now: number): number => {
  const end = Math.max(
    now,
    db.one<{ last_hold_at: number }>("SELECT last_hold_at FROM usage_limit_backoff WHERE hold_key = ?", USAGE_LIMIT_PACE_KEY)
      ?.last_hold_at ?? 0,
  );
  db.run(
    `INSERT INTO usage_limit_backoff (hold_key, holds, last_hold_at) VALUES (?, 0, ?)
     ON CONFLICT (hold_key) DO UPDATE SET last_hold_at = excluded.last_hold_at`,
    USAGE_LIMIT_PACE_KEY,
    end + USAGE_LIMIT_PACE_MS,
  );
  return Math.max(now, end - (USAGE_LIMIT_AT_ONCE - 1) * USAGE_LIMIT_PACE_MS);
};

/** After an outage several turns are overdue together. The line behind this one moves back as a whole and keeps its order. */
const keepUsageLimitPace = (db: OwnerDb, threadId: string, now: number): void => {
  const next = db.one<{ at: number | null }>(
    "SELECT MIN(run_at) AS at FROM owner_jobs WHERE kind = ? AND id <> ? AND json_extract(payload, '$.paced') = 1",
    USAGE_LIMIT_AGENT_JOB,
    heldAgentJobId(threadId),
  )?.at;
  if (next == null) return;
  const late = now + USAGE_LIMIT_PACE_MS - next;
  if (late <= USAGE_LIMIT_PACE_MS / 2) return;
  db.run(
    "UPDATE owner_jobs SET run_at = run_at + ? WHERE kind = ? AND id <> ? AND json_extract(payload, '$.paced') = 1",
    late,
    USAGE_LIMIT_AGENT_JOB,
    heldAgentJobId(threadId),
  );
  db.run("UPDATE usage_limit_backoff SET last_hold_at = last_hold_at + ? WHERE hold_key = ?", late, USAGE_LIMIT_PACE_KEY);
};

/**
 * Who takes the turn that has come up: agents of a conversation the person is waiting in (their message is unanswered,
 * or its reply is held too), then the rest in line, with work a schedule started last.
 */
const nextHeldAgent = (db: OwnerDb, now: number): { run_at: number; payload: string } | null =>
  db.one<{ run_at: number; payload: string }>(
    `SELECT j.run_at, j.payload FROM owner_jobs j
       JOIN agent_threads t ON t.thread_id = json_extract(j.payload, '$.threadId')
        AND t.attempt_generation = json_extract(j.payload, '$.attemptGeneration')
      WHERE j.kind = ? AND (j.run_at <= ? OR json_extract(j.payload, '$.paced') = 1)
        AND t.status = 'waiting_for_user' AND t.hold_reason = 'usage_limit'
      ORDER BY CASE
          WHEN EXISTS (SELECT 1 FROM conversations c WHERE c.conversation_id IN (t.conversation_id, t.origin_conversation_id)
                         AND c.deleted_at IS NULL AND c.last_role = 'user')
            OR EXISTS (SELECT 1 FROM usage_limit_pauses p WHERE p.conversation_id IN (t.conversation_id, t.origin_conversation_id)
                         AND p.hold_key = '') THEN 0
          WHEN t.scheduled = 1 THEN 2
          ELSE 1 END, j.run_at, j.rowid
      LIMIT 1`,
    USAGE_LIMIT_AGENT_JOB,
    now,
  );
/** The plan a cloud agent's limit belongs to: the one its model runs on. */
const limitedPlanOf = (thread: Pick<ThreadRow, "execution_json">): "Claude" | "ChatGPT" =>
  thread.execution_json && parseCloudExecutionSelection(JSON.parse(thread.execution_json))?.engine === "chatgpt"
    ? "ChatGPT"
    : "Claude";

const CHATGPT_LIMIT_HOLD_MESSAGE =
  "Waiting for the ChatGPT usage limit to reset; it continues automatically once it does.";

const usageLimitHoldMessage = (limit: ClaudeUsageLimit): string =>
  limit.monthly
    ? `${USAGE_LIMIT_HOLD_PREFIX}: Claude's monthly spend limit is reached; it continues when Resume is pressed on the chat's card, within three days.`
    : limit.resetsAt !== undefined
    ? `${USAGE_LIMIT_HOLD_PREFIX} at ${new Date(limit.resetsAt).toISOString()}; it continues automatically then.`
    : `${USAGE_LIMIT_HOLD_PREFIX}; it continues automatically once it does.`;

const usageLimitHeldCard = (db: OwnerDb, thread: ThreadRow, limit: ClaudeUsageLimit): AgentThreadEffects["cards"][number] | null => {
  const conversationId = thread.parent_thread_id === null ? journalConversationOf(db, thread) : null;
  if (!conversationId || !thread.owner_generation) return null;
  return {
    conversationId,
    ownerGeneration: thread.owner_generation,
    sourceTurnId: `usage-limit:${thread.thread_id}:${thread.attempt_generation}`,
    card: {
      type: "usage-limit",
      state: "held",
      threadId: thread.thread_id,
      ...(limit.resetsAt !== undefined ? { until: limit.resetsAt } : {}),
      ...(limit.monthly ? { monthly: true as const } : {}),
    } satisfies ClaudeUsageLimitCard,
  };
};

const holdAgentForUsageLimit = (
  db: OwnerDb,
  jobs: OwnerJobs,
  effects: AgentThreadEffects,
  thread: ThreadRow,
  limit: ClaudeUsageLimit,
  now: number,
  rotate: boolean,
): { reason: HoldReason; until: number } => {
  const hold = limit.monthly
    ? { reason: "usage_limit_monthly" as const, until: now + USAGE_LIMIT_MONTHLY_HOLD_MS }
    : { reason: "usage_limit" as const, until: rotate ? now : usageLimitResumeAt(db, `agent:${thread.thread_id}`, limit, now) };
  jobs.schedule(
    USAGE_LIMIT_AGENT_JOB,
    hold.until,
    { threadId: thread.thread_id, attemptGeneration: thread.attempt_generation, ...(rotate ? { rotate } : {}) },
    { id: heldAgentJobId(thread.thread_id) },
  );
  const card = rotate ? null : usageLimitHeldCard(db, thread, limit);
  if (card) effects.cards.push(card);
  return hold;
};

const postUsageLimitResumed = async (
  ctx: OwnerContext,
  args: { conversationId: string; ownerGeneration: string; key: string; threadId?: string },
): Promise<boolean> =>
  await ctx.host.postConversationCard({
    conversationId: args.conversationId,
    ownerGeneration: args.ownerGeneration,
    sourceTurnId: `usage-limit-resumed:${args.key}`,
    card: {
      type: "usage-limit",
      state: "resumed",
      ...(args.threadId ? { threadId: args.threadId } : {}),
    } satisfies ClaudeUsageLimitCard,
  });

const resumeHeldAgent = async (ctx: OwnerContext, thread: ThreadRow & { owner_generation: string }, rotate = false): Promise<void> => {
  const commandId = `ulr-${(await sha256Hex(`${thread.thread_id}:${thread.attempt_generation}`)).slice(0, 40)}`;
  await controlAgent(ctx, {
    commandId,
    kind: "resume",
    thread,
    ownerGeneration: thread.owner_generation,
    text: usageLimitResumePrompt(limitedPlanOf(thread)),
    source: "owner:usage-limit",
    detail: {
      reason: rotate
        ? "claude_account_failover"
        : limitedPlanOf(thread) === "ChatGPT" ? "chatgpt_usage_limit_reset" : "claude_usage_limit_reset",
    },
    next: { clientMsgId: commandId, fingerprint: "usage-limit-resume" },
  });
  if (rotate) return;
  const conversationId = thread.parent_thread_id === null ? journalConversationOf(ctx.db, thread) : null;
  if (conversationId) {
    await postUsageLimitResumed(ctx, {
      conversationId,
      ownerGeneration: thread.owner_generation,
      key: `${thread.thread_id}:${thread.attempt_generation}`,
      threadId: thread.thread_id,
    });
  }
};

const stillHeld = (db: OwnerDb, job: HeldAgentJob): (ThreadRow & { owner_generation: string }) | null => {
  const thread = readThread(db, job.threadId);
  return thread &&
    thread.status === "waiting_for_user" &&
    thread.attempt_generation === job.attemptGeneration &&
    thread.hold_reason !== null &&
    thread.owner_generation
    ? { ...thread, owner_generation: thread.owner_generation }
    : null;
};

/** The accounts ran out while this agent stood in line: it waits for the first reset instead of starting just to fail. */
const waitForClaudeAccount = async (ctx: OwnerContext, thread: ThreadRow, job: HeldAgentJob, resetsAt: number): Promise<void> => {
  const until = resetsAt + USAGE_LIMIT_RESET_MARGIN_MS;
  recordAgentChange(
    ctx.db,
    {
      threadId: thread.thread_id,
      kind: "usage_limit_held",
      source: "owner:usage-limit",
      detail: { claudeUsageLimit: resetsAt },
      now: ctx.now,
    },
    () =>
      ctx.db.run(
        "UPDATE agent_threads SET hold_until = ?, error_message = ?, updated_at = MAX(updated_at + 1, ?) WHERE thread_id = ?",
        until,
        usageLimitHoldMessage({ resetsAt }),
        ctx.now,
        thread.thread_id,
      ),
  );
  ctx.jobs.schedule(
    USAGE_LIMIT_AGENT_JOB,
    until,
    { threadId: job.threadId, attemptGeneration: job.attemptGeneration } satisfies HeldAgentJob,
    { id: heldAgentJobId(thread.thread_id) },
  );
  const card = usageLimitHeldCard(ctx.db, thread, { resetsAt });
  if (card) await ctx.host.postConversationCard(card);
};

const resumeAgentAfterUsageLimit = async (ctx: OwnerContext, raw: unknown): Promise<void> => {
  let payload = raw as HeldAgentJob | null;
  if (typeof payload?.threadId !== "string" || typeof payload.attemptGeneration !== "number") return;
  let thread = stillHeld(ctx.db, payload);
  if (!thread) return;
  if (thread.hold_reason === "usage_limit") {
    const full = limitedPlanOf(thread) === "Claude" ? cloudClaudeFullUntil(ctx.db, ctx.now) : null;
    if (full !== null) return await waitForClaudeAccount(ctx, thread, payload, full);
    if (payload.paced) {
      keepUsageLimitPace(ctx.db, thread.thread_id, ctx.now);
    } else {
      const at = takeUsageLimitTurn(ctx.db, ctx.now);
      if (at > ctx.now) {
        ctx.jobs.schedule(USAGE_LIMIT_AGENT_JOB, at, { ...payload, paced: true }, { id: heldAgentJobId(thread.thread_id) });
        return;
      }
    }
    const first = nextHeldAgent(ctx.db, ctx.now);
    const job = first && (JSON.parse(first.payload) as HeldAgentJob);
    const ahead = job && job.threadId !== thread.thread_id ? stillHeld(ctx.db, job) : null;
    if (first && job && ahead) {
      // They trade places. The other one's own job stays: it finds its agent running, or starts it if this run dies here.
      ctx.jobs.schedule(
        USAGE_LIMIT_AGENT_JOB,
        first.run_at,
        { ...payload, paced: job.paced === true } satisfies HeldAgentJob,
        { id: heldAgentJobId(thread.thread_id) },
      );
      payload = job;
      thread = ahead;
    }
  }
  await startHeldAgent(ctx, payload, thread);
};

const startHeldAgent = async (
  ctx: OwnerContext,
  payload: HeldAgentJob,
  thread: ThreadRow & { owner_generation: string },
): Promise<void> => {
  const end = async (errorMessage: string, detail: Record<string, unknown>) => {
    await settleCloudAttempt(ctx, thread, {
      from: ["waiting_for_user"],
      status: "failed",
      errorMessage,
      source: "owner:usage-limit",
      detail,
    });
    const conversationId = thread.parent_thread_id === null ? journalConversationOf(ctx.db, thread) : null;
    if (conversationId) {
      await postUsageLimitResumed(ctx, {
        conversationId,
        ownerGeneration: thread.owner_generation,
        key: `${thread.thread_id}:${thread.attempt_generation}:ended`,
        threadId: thread.thread_id,
      });
    }
  };
  if (thread.hold_reason === "usage_limit_monthly") {
    await end(
      "Claude's monthly spend limit was still reached after three days, so this agent stopped. send_message continues it once the limit is raised.",
      { hold: thread.hold_reason, expired: true },
    );
    return;
  }
  try {
    await resumeHeldAgent(ctx, thread, payload.rotate === true);
  } catch (error) {
    if (ctx.now < (thread.hold_until ?? thread.updated_at ?? 0) + USAGE_LIMIT_RESUME_GIVE_UP_MS) {
      ctx.jobs.schedule(USAGE_LIMIT_AGENT_JOB, ctx.now + USAGE_LIMIT_RESUME_RETRY_MS, { ...payload, paced: false }, {
        id: heldAgentJobId(thread.thread_id),
      });
      return;
    }
    await end(`It could not continue after the Claude usage limit reset: ${clip(errorReason(error), 500)}`, {
      hold: thread.hold_reason,
      resumeFailed: errorReason(error),
    });
  }
};

const holdConversationForUsageLimit = (ctx: OwnerContext, raw: unknown): { resumeAt: number | null } => {
  const args = object({
    conversationId: string(),
    ownerGeneration: string(),
    resetsAt: optional(number()),
    monthly: optional(boolean()),
    accountKey: optional(string({ max: 64 })),
    choice: optional(object({ limited: literal("fable", "opus"), switchTo: literal("opus", "sonnet"), until: number({ int: true, min: 1 }), forDefault: optional(literal(true)) })),
  })(raw);
  notePause(ctx.db, {
    conversationId: args.conversationId,
    key: "",
    deviceId: null,
    ownerGeneration: args.ownerGeneration,
    until: args.resetsAt ?? null,
    monthly: args.monthly === true,
    ...(!args.monthly && isCloudClaudeAccountKey(args.accountKey) && args.choice ? { accountKey: args.accountKey, choice: args.choice } : {}),
    now: ctx.now,
  });
  if (args.monthly) {
    ctx.jobs.cancel(`usage-limit:conversation:${args.conversationId}`);
    return { resumeAt: null };
  }
  const resumeAt = usageLimitResumeAt(
    ctx.db,
    `conversation:${args.conversationId}`,
    args.resetsAt !== undefined ? { resetsAt: args.resetsAt } : {},
    ctx.now,
  );
  ctx.jobs.schedule(
    USAGE_LIMIT_CONVERSATION_JOB,
    resumeAt,
    { conversationId: args.conversationId, ownerGeneration: args.ownerGeneration, heldAt: ctx.now },
    { id: `usage-limit:conversation:${args.conversationId}` },
  );
  return { resumeAt };
};

const releaseConversationHold = (ctx: OwnerContext, raw: unknown): { released: boolean } => {
  const args = object({ conversationId: string(), ownerGeneration: string() })(raw);
  const held = ctx.db.one<{ conversation_id: string }>(
    "SELECT conversation_id FROM usage_limit_pauses WHERE conversation_id = ? AND hold_key = '' AND device_id IS NULL",
    args.conversationId,
  );
  ctx.db.run(
    "DELETE FROM usage_limit_pauses WHERE conversation_id = ? AND hold_key = '' AND device_id IS NULL",
    args.conversationId,
  );
  ctx.jobs.cancel(`usage-limit:conversation:${args.conversationId}`);
  return { released: held !== null };
};

const resumeConversationAfterUsageLimit = async (ctx: OwnerContext, raw: unknown): Promise<void> => {
  const payload = raw as { conversationId?: unknown; ownerGeneration?: unknown; heldAt?: unknown; requestId?: unknown; switchModel?: unknown } | null;
  if (typeof payload?.conversationId !== "string" || typeof payload.ownerGeneration !== "string") return;
  const held = ctx.db.one<{ created_at: number; account_key: string | null; choice_json: string | null; until: number | null; monthly: number }>(
    `SELECT p.created_at, p.account_key, p.choice_json, p.until, p.monthly FROM usage_limit_pauses p JOIN conversations c USING (conversation_id)
      WHERE p.conversation_id = ? AND p.hold_key = '' AND p.device_id IS NULL AND p.owner_generation = ? AND c.deleted_at IS NULL`,
    payload.conversationId, payload.ownerGeneration,
  );
  if (!held || (typeof payload.heldAt === "number" && payload.heldAt !== held.created_at)) return;
  const choice = held.choice_json && parseCloudModelSwitch(JSON.parse(held.choice_json));
  if (payload.switchModel === true && held.account_key && choice && choice.until > ctx.now) {
    ctx.db.run("DELETE FROM claude_model_switches WHERE until <= ?", ctx.now);
    ctx.db.run(
      `INSERT INTO claude_model_switches (account_key, limited, until, choice_json) VALUES (?, ?, ?, ?)
       ON CONFLICT (account_key, limited) DO UPDATE SET until = excluded.until, choice_json = excluded.choice_json`,
      held.account_key, choice.limited, choice.until, held.choice_json,
    );
  }
  const key = String(held.created_at);
  const jobId = `usage-limit:conversation:${payload.conversationId}`;
  const job = payload.requestId
    ? null
    : ctx.db.one<{ attempts: number }>("SELECT attempts FROM owner_jobs WHERE id = ?", jobId);
  const resumeKey = job && job.attempts > 0 ? `${key}:a${job.attempts}` : key;
  const resumedPosted = !payload.requestId
    ? await postUsageLimitResumed(ctx, { conversationId: payload.conversationId, ownerGeneration: payload.ownerGeneration, key: resumeKey })
    : false;
  try {
    await ctx.host.startAgentMessageTurn({
      ownerGeneration: payload.ownerGeneration,
      conversationId: payload.conversationId,
      clientMsgId: `ulr-${key}`,
      prompt: CLAUDE_USAGE_LIMIT_RESUME_PROMPT,
      userTurn: true,
    });
  } catch (error) {
    const exhausted = !payload.requestId && (
      !job ||
      job.attempts + 1 >= USAGE_LIMIT_CONVERSATION_MAX_ATTEMPTS ||
      ctx.now >= (held.until ?? held.created_at) + USAGE_LIMIT_RESUME_GIVE_UP_MS
    );
    if (exhausted) {
      if (!resumedPosted) {
        await postUsageLimitResumed(ctx, {
          conversationId: payload.conversationId,
          ownerGeneration: payload.ownerGeneration,
          key: `${key}:exhausted`,
        });
      }
      ctx.db.run(
        "DELETE FROM usage_limit_pauses WHERE conversation_id = ? AND hold_key = '' AND device_id IS NULL AND created_at = ?",
        payload.conversationId,
        held.created_at,
      );
      ctx.jobs.cancel(jobId);
      throw error;
    }
    if (ctx.db.one("SELECT 1 FROM usage_limit_pauses WHERE conversation_id = ? AND hold_key = '' AND device_id IS NULL AND created_at = ?", payload.conversationId, held.created_at)) {
      await ctx.host.postConversationCard({
        conversationId: payload.conversationId,
        ownerGeneration: payload.ownerGeneration,
        sourceTurnId: `usage-limit-retry:${key}:${typeof payload.requestId === "string" ? payload.requestId : ctx.now}`,
        card: { type: "usage-limit", state: "held", ...(held.until !== null ? { until: held.until } : {}),
          ...(held.monthly ? { monthly: true as const } : {}), ...(choice ? { offer: claudeModelLimitOffer(choice.limited, choice.switchTo) } : {}) } satisfies ClaudeUsageLimitCard,
      });
    }
    throw error;
  }
  if (ctx.db.one("SELECT 1 FROM usage_limit_pauses WHERE conversation_id = ? AND hold_key = '' AND created_at <> ?", payload.conversationId, held.created_at)) return;
  ctx.db.run("DELETE FROM usage_limit_pauses WHERE conversation_id = ? AND hold_key = '' AND device_id IS NULL AND created_at = ?", payload.conversationId, held.created_at);
  ctx.jobs.cancel(`usage-limit:conversation:${payload.conversationId}`);
};

const notePause = (
  db: OwnerDb,
  pause: {
    conversationId: string;
    key: string;
    accountKey?: string;
    choice?: CloudModelSwitch;
    deviceId: string | null;
    ownerGeneration: string;
    until: number | null;
    monthly: boolean;
    now: number;
  },
): void => {
  db.run(
    `INSERT INTO usage_limit_pauses
       (conversation_id, hold_key, thread_id, device_id, owner_generation, until, monthly, created_at, account_key, choice_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (conversation_id, hold_key) DO UPDATE SET
       thread_id = excluded.thread_id, device_id = excluded.device_id,
       owner_generation = excluded.owner_generation, until = excluded.until,
       monthly = excluded.monthly, created_at = excluded.created_at, account_key = excluded.account_key, choice_json = excluded.choice_json`,
    pause.conversationId,
    pause.key,
    null,
    pause.deviceId,
    pause.ownerGeneration,
    pause.until,
    pause.monthly ? 1 : 0,
    pause.now,
    pause.accountKey ?? null,
    pause.choice ? JSON.stringify(pause.choice) : null,
  );
};

const noteUsageLimit = async (
  ctx: OwnerContext,
  args: AgentThreadCalls["usageLimits.note"]["args"],
): Promise<AgentThreadCalls["usageLimits.note"]["result"]> => {
  await assertGeneration(ctx, args.ownerGeneration);
  if (args.threadId) {
    const threadId = args.threadId;
    const held = args.state === "held";
    recordAgentChange(
      ctx.db,
      {
        threadId,
        kind: held ? "usage_limit_held" : "usage_limit_released",
        source: `device:${args.originDeviceId}`,
        detail: { holdId: args.holdId },
        now: ctx.now,
      },
      () =>
        ctx.db.run(
          `UPDATE agent_threads SET hold_reason = ?, hold_until = ?
            WHERE thread_id = ? AND status = 'running' AND (? = 1 OR hold_reason IS NOT NULL)`,
          held ? (args.monthly ? "usage_limit_monthly" : "usage_limit") : null,
          held ? (args.until ?? null) : null,
          threadId,
          held ? 1 : 0,
        ),
    );
  } else if (args.state === "held") {
    notePause(ctx.db, {
      conversationId: args.conversationId,
      key: "",
      deviceId: args.originDeviceId,
      ownerGeneration: args.ownerGeneration,
      until: args.until ?? null,
      monthly: args.monthly === true,
      now: ctx.now,
    });
  } else {
    ctx.db.run(
      "DELETE FROM usage_limit_pauses WHERE conversation_id = ? AND hold_key = '' AND device_id = ?",
      args.conversationId,
      args.originDeviceId,
    );
  }
  const posted = await ctx.host.postConversationCard({
    conversationId: args.conversationId,
    ownerGeneration: args.ownerGeneration,
    sourceTurnId: `usage-limit:${args.originDeviceId}:${args.holdId}:${args.state}`,
    card: {
      type: "usage-limit",
      state: args.state,
      deviceId: args.originDeviceId,
      ...(args.threadId ? { threadId: args.threadId } : {}),
      ...(args.state === "held" && args.until !== undefined ? { until: args.until } : {}),
      ...(args.state === "held" && args.monthly ? { monthly: true as const } : {}),
      ...(args.state === "held" && args.offer ? { offer: args.offer } : {}),
    } satisfies ClaudeUsageLimitCard,
  });
  return { posted };
};

const resumeUsageLimit = async (
  ctx: OwnerContext,
  args: AgentThreadCalls["usageLimits.resume"]["args"],
): Promise<AgentThreadCalls["usageLimits.resume"]["result"]> => {
  const snapshot = await ctx.host.snapshot();
  if (!snapshot.writable) throw new RpcError("CONFLICT", "Account data is currently being reset or deleted.");
  const ownerGeneration = snapshot.ownerGeneration;
  let cloud = 0;
  const held = ctx.db.all<ThreadRow>(
    `SELECT * FROM agent_threads
      WHERE (conversation_id = ? OR origin_conversation_id = ?) AND status = 'waiting_for_user' AND hold_reason IS NOT NULL`,
    args.conversationId,
    args.conversationId,
  );
  const reply = ctx.db.one<{ owner_generation: string; created_at: number }>(
    `SELECT owner_generation, created_at FROM usage_limit_pauses
      WHERE conversation_id = ? AND hold_key = '' AND device_id IS NULL`,
    args.conversationId,
  );
  await ctx.host.postConversationCard({
    conversationId: args.conversationId,
    ownerGeneration,
    sourceTurnId: `usage-limit-resume:${args.requestId}`,
    card: {
      type: "usage-limit",
      state: "resumed",
      resume: true,
      ...(args.switch ? { switch: true as const } : {}),
      requestId: args.requestId,
    } satisfies ClaudeUsageLimitCard,
  });
  for (const thread of held) {
    if (!thread.owner_generation) continue;
    ctx.jobs.cancel(`usage-limit:agent:${thread.thread_id}`);
    await resumeHeldAgent(ctx, { ...thread, owner_generation: thread.owner_generation });
    cloud += 1;
  }
  if (reply) {
    await resumeConversationAfterUsageLimit(ctx, {
      conversationId: args.conversationId,
      ownerGeneration: reply.owner_generation,
      heldAt: reply.created_at,
      requestId: args.requestId,
      ...(args.switch ? { switchModel: true } : {}),
    });
    cloud += 1;
  }
  ctx.db.run("DELETE FROM usage_limit_pauses WHERE conversation_id = ? AND device_id IS NOT NULL", args.conversationId);
  ctx.db.run(
    `UPDATE agent_threads SET hold_reason = NULL, hold_until = NULL
      WHERE (conversation_id = ? OR origin_conversation_id = ?) AND status = 'running' AND hold_reason IS NOT NULL`,
    args.conversationId,
    args.conversationId,
  );
  return { cloud };
};

const resolveSafeguard = async (
  ctx: OwnerContext,
  args: AgentThreadCalls["safeguards.resolve"]["args"],
): Promise<AgentThreadCalls["safeguards.resolve"]["result"]> => {
  const snapshot = await ctx.host.snapshot();
  if (!snapshot.writable) throw new RpcError("CONFLICT", "Account data is currently being reset or deleted.");
  const { card, ranInCloud } = await ctx.host.resolveSafeguard({
    conversationId: args.conversationId,
    ownerGeneration: snapshot.ownerGeneration,
    action: args.action,
    requestId: args.requestId,
  });
  if (card.state === "switched" && ranInCloud) {
    await ctx.host.startAgentMessageTurn({
      ownerGeneration: snapshot.ownerGeneration,
      conversationId: args.conversationId,
      clientMsgId: `sgc-${args.requestId}`.slice(0, 64),
      prompt: SAFEGUARD_CONTINUE_PROMPT,
      execution: selectCloudModel(ctx, card.pick),
      userTurn: true,
    });
  }
  return { card };
};

const switchOwnModel = async (ctx: OwnerContext, raw: unknown): Promise<{ label: string; execution: CloudExecutionSelection }> => {
  const args = object({
    ownerGeneration: generation,
    conversationId: id(256),
    requestId: id(),
    pick: string({ min: 1, max: 200 }),
    brief: optional(string({ max: AGENT_PROMPT_MAX_CHARS })),
  })(raw);
  await assertGeneration(ctx, args.ownerGeneration);
  const pick = args.pick.trim();
  let execution: CloudExecutionSelection;
  try {
    execution = resolveCloudSpawnExecution(pick, (await ctx.host.snapshot()).execution);
  } catch (error) {
    throw new RpcError("BAD_REQUEST", error instanceof Error ? error.message : `"${pick}" isn't a model Stella's cloud runs.`);
  }
  await assertExecutionAvailable(ctx, execution);
  const selected = selectCloudModel(ctx, pick);
  if (args.brief?.trim()) {
    await ctx.host.startAgentMessageTurn({
      ownerGeneration: args.ownerGeneration,
      conversationId: args.conversationId,
      clientMsgId: `swm-${(await sha256Hex(`${args.conversationId}\0${args.requestId}`)).slice(0, 48)}`,
      prompt: args.brief,
      execution: selected,
      userTurn: true,
    });
  }
  return { label: pick, execution: selected };
};

export type AgentThreadEffects = {
  cards: Array<{ conversationId: string; ownerGeneration: string; sourceTurnId: string; card: unknown }>;
};

const threadOutputFiles = (db: OwnerDbReader, threadId: string): unknown[] => {
  const turns = db.all<{ turn_id: string }>(
    "SELECT turn_id FROM agent_turns WHERE thread_id = ? ORDER BY created_at DESC LIMIT 3",
    threadId,
  );
  const byPath = new Map<string, unknown>();
  for (const { turn_id } of turns.reverse()) {
    for (const file of db.all<{ path: string; entry_json: string }>(
      "SELECT path, entry_json FROM agent_turn_files WHERE turn_id = ? ORDER BY updated_at",
      turn_id,
    )) {
      byPath.set(file.path, JSON.parse(file.entry_json));
    }
  }
  return [...byPath.values()].slice(0, OUTPUT_FILE_CARD_MAX);
};

const ownerEventKey = (event: AgentThreadEvent): string => `owner-event:${event.kind}:${event.key}`;

const threadIdleOf = (thread: Pick<ThreadRow, "idle_json">): { idle: boolean; at: number } | undefined => {
  if (!thread.idle_json) return undefined;
  try {
    const parsed = JSON.parse(thread.idle_json) as { idle?: unknown; at?: unknown };
    return typeof parsed.at === "number" ? { idle: parsed.idle === true, at: parsed.at } : undefined;
  } catch {
    return undefined;
  }
};

const threadIdleWaitOf = (
  thread: Pick<ThreadRow, "idle_json" | "attempt_generation">,
): { waitingFor: string; wakers?: string[] } | undefined => {
  if (!thread.idle_json) return undefined;
  try {
    const parsed = JSON.parse(thread.idle_json) as { idle?: unknown; attempt?: unknown; waitingFor?: unknown; wakers?: unknown };
    if (parsed.idle !== true || parsed.attempt !== thread.attempt_generation) return undefined;
    if (typeof parsed.waitingFor !== "string" || !parsed.waitingFor.trim()) return undefined;
    const wakers = Array.isArray(parsed.wakers) ? parsed.wakers.filter((waker): waker is string => typeof waker === "string") : [];
    return { waitingFor: parsed.waitingFor, ...(wakers.length ? { wakers } : {}) };
  } catch {
    return undefined;
  }
};

// The delivery streams for a hosted thread and its dispatch turn are separate.
// A late turn.started must not reopen a finished (or superseded) attempt.
const settledDispatch = (
  db: OwnerDbReader,
  threadId: string,
  generation: number,
  owner: string | null,
): { status: TerminalStatus; at: number } | null => {
  const thread = db.one<Pick<ThreadRow, "attempt_generation" | "owner_generation" | "status" | "updated_at">>(
    "SELECT attempt_generation, owner_generation, status, updated_at FROM agent_threads WHERE thread_id = ?",
    threadId,
  );
  if (!thread || (owner !== null && thread.owner_generation !== null && thread.owner_generation !== owner)) return null;
  if (thread.attempt_generation > generation) return { status: "canceled", at: thread.updated_at };
  const status = agentStatusOf(thread.status);
  return thread.attempt_generation === generation && status !== null && TERMINAL_STATUSES.has(status)
    ? { status: agentThreadTerminalStatus(status), at: thread.updated_at }
    : null;
};

const finishOldDispatch = (
  db: OwnerDb,
  threadId: string,
  turnId: string,
  ended: { status: TerminalStatus; at: number },
  now: number,
): void => {
  recordAgentChange(
    db,
    {
      threadId: threadId,
      turnId: turnId,
      kind: "attempt_ended",
      key: `dispatch-repair:${turnId}`,
      source: "owner:dispatch-repair",
      now,
    },
    () => db.run(
      "UPDATE agent_turns SET status = ?, updated_at = MAX(updated_at, ?) WHERE turn_id = ? AND status = 'running'",
      ended.status,
      ended.at,
      turnId,
    ),
  );
};

// The other possible order: the dispatch already exists, but a later
// generation overtakes it before the first terminal event is delivered.
// Only the original attempt is superseded, not the new thread generation.
agentChangeHooks.push((db, threadId, now, applied) => {
  const previous = applied.threadBefore?.attempt_generation;
  const next = applied.threadPatch?.attempt_generation;
  if (typeof previous !== "number" || typeof next !== "number" || next <= previous) return;
  for (const row of db.all<{ turn_id: string }>(
    "SELECT turn_id FROM agent_turns WHERE thread_id = ? AND attempt_generation = ? AND status = 'running'",
    threadId,
    previous,
  )) {
    finishOldDispatch(db, threadId, row.turn_id, { status: "canceled", at: now }, now);
  }
});

const SETTLE_DISPATCH_JOB = "agentThreads.settleOldDispatches";

// One pass over the turns present at upgrade. Page the primary table before
// filtering by status so even a large, fully settled owner does bounded work.
const SETTLE_DISPATCH_PAGE = 512;
// Above the owner alarm's hot-rearm limit (2 s): a long sweep is not a runaway
// loop, and must not put this account's other jobs into backoff.
const SETTLE_DISPATCH_STEP_MS = 5_000;
const settleOldDispatches = (ctx: OwnerContext, range: { after: number; through: number }): void => {
  const rows = ctx.db.all<{
    cursor: number; thread_id: string | null; turn_id: string; owner_generation: string | null;
    attempt_generation: number | null; status: string;
  }>(
    `SELECT rowid AS cursor, thread_id, turn_id, owner_generation, attempt_generation, status
       FROM agent_turns WHERE rowid > ? AND rowid <= ? ORDER BY rowid LIMIT ?`,
    range.after,
    range.through,
    SETTLE_DISPATCH_PAGE,
  );
  for (const row of rows) {
    if (row.status !== "running" || row.thread_id === null || row.attempt_generation === null) continue;
    const ended = settledDispatch(ctx.db, row.thread_id, row.attempt_generation, row.owner_generation);
    if (!ended) continue;
    // Historical cleanup only: no ledger event or agent hooks. Even a
    // turn-only event can reawaken reports, reminders or memory upkeep.
    ctx.db.run(
      "UPDATE agent_turns SET status = ?, updated_at = MAX(updated_at, ?) WHERE turn_id = ? AND status = 'running'",
      ended.status,
      ended.at,
      row.turn_id,
    );
  }
  const after = rows.at(-1)?.cursor;
  if (after !== undefined && after < range.through) {
    ctx.jobs.schedule(SETTLE_DISPATCH_JOB, ctx.now + SETTLE_DISPATCH_STEP_MS, { after, through: range.through }, { id: SETTLE_DISPATCH_JOB });
  }
};

export const applyAgentThreadEvent = (
  db: OwnerDb,
  event: AgentThreadEvent,
  effects: AgentThreadEffects,
  jobs?: OwnerJobs,
): void => {
  switch (event.kind) {
    case "turn.started": {
      if (event.turnKind !== "agent" || readTurn(db, event.turnId)) return;
      const ended = event.threadId && event.attemptGeneration !== undefined
        ? settledDispatch(db, event.threadId, event.attemptGeneration, event.ownerGeneration)
        : null;
      const insert = () => {
        db.run(
          `INSERT INTO agent_turns
             (turn_id, thread_id, conversation_id, owner_generation, attempt_generation,
              status, client_msg_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT DO NOTHING`,
          event.turnId,
          event.threadId ?? null,
          event.conversationId,
          event.ownerGeneration,
          event.attemptGeneration ?? null,
          ended?.status ?? "running",
          event.clientMsgId ?? null,
          event.createdAt,
          Math.max(event.createdAt, ended?.at ?? 0),
        );
        if (event.threadId) {
          freezeTurnCut(db, {
            turnId: event.turnId,
            threadId: event.threadId,
            clientMsgId: event.clientMsgId ?? null,
            attempt: event.attemptGeneration ?? null,
          });
        }
      };
      if (!event.threadId) {
        insert();
        return;
      }
      recordAgentChange(
        db,
        {
          threadId: event.threadId,
          turnId: event.turnId,
          kind: ended ? "attempt_ended" : "turn_recorded",
          key: ownerEventKey(event),
          source: `cloud:${event.conversationId}`,
          now: event.createdAt,
        },
        insert,
      );
      return;
    }
    case "turn.event": {
      const turn = readTurn(db, event.turnId);
      if (!turn || !turn.thread_id) return;
      if (
        event.attemptGeneration !== undefined &&
        turn.attempt_generation !== null &&
        event.attemptGeneration !== turn.attempt_generation
      ) {
        return;
      }
      if (event.eventKind === "output_files") {
        const files = (event.payload as { files?: unknown } | null)?.files;
        if (!Array.isArray(files)) return;
        for (const entry of files) {
          const path = (entry as { path?: unknown } | null)?.path;
          if (typeof path !== "string" || !path) continue;
          db.run(
            `INSERT INTO agent_turn_files (turn_id, path, entry_json, updated_at) VALUES (?, ?, ?, ?)
             ON CONFLICT (turn_id, path) DO UPDATE SET entry_json = excluded.entry_json, updated_at = excluded.updated_at`,
            turn.turn_id,
            path,
            JSON.stringify(entry),
            event.createdAt,
          );
        }
        return;
      }
      if (event.terminal) {
        recordAgentChange(
          db,
          {
            threadId: turn.thread_id,
            turnId: turn.turn_id,
            kind: "attempt_ended",
            key: ownerEventKey(event),
            source: `cloud:${turn.conversation_id ?? ""}`,
            now: event.createdAt,
          },
          () =>
            db.run(
              "UPDATE agent_turns SET status = ?, updated_at = ? WHERE turn_id = ? AND status IN ('running', 'waiting_for_user')",
              event.terminalStatus ?? "failed",
              event.createdAt,
              turn.turn_id,
            ),
        );
        const thread = readThread(db, turn.thread_id);
        if (jobs && thread && ACTIVE_STATUSES.has(thread.status) && thread.attempt_generation === turn.attempt_generation) {
          armLiveness(jobs, thread, event.createdAt + LIVENESS_RECHECK_MS);
        }
      }
      return;
    }
    case "thread.spawned": {
      const thread = readThread(db, event.threadId);
      const change = {
        threadId: event.threadId,
        key: ownerEventKey(event),
        source: `${event.harness ?? "cloud"}:${event.conversationId}`,
        now: event.createdAt,
      };
      if (!thread) {
        recordAgentChange(db, { ...change, kind: "spawned" }, () =>
          db.run(
            `INSERT INTO agent_threads
               (thread_id, conversation_id, owner_generation, parent_turn_id, parent_thread_id,
                origin_device_id, origin_conversation_id, description, placement,
                agent_type, execution_json, harness, workspace, attempt_generation, status, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'cloud', 'general', ?, ?, ?, ?, 'running', ?, ?)`,
            event.threadId,
            event.conversationId,
            event.ownerGeneration,
            event.parentTurnId,
            event.parentThreadId ?? null,
            event.originDeviceId ?? null,
            event.originConversationId ?? null,
            clip(event.description, 1_000),
            JSON.stringify(event.execution),
            event.harness ?? null,
            isAgentWorkspaceSize(event.workspace) ? event.workspace : null,
            event.attemptGeneration,
            event.createdAt,
            event.createdAt,
          ),
        );
        const spawned = readThread(db, event.threadId);
        if (jobs && spawned) {
          armLiveness(jobs, spawned, event.createdAt + LIVENESS_EVERY_MS);
          enrollLateChild(db, jobs, spawned, event.createdAt);
        }
        return;
      }
      if (
        event.harness !== undefined &&
        (thread.harness !== event.harness || thread.conversation_id !== event.conversationId)
      ) {
        return;
      }
      if (event.attemptGeneration <= thread.attempt_generation) {
        if (event.attemptGeneration === thread.attempt_generation && thread.parent_turn_id === null) {
          recordAgentChange(db, { ...change, kind: "parent_linked" }, () =>
            db.run(
              "UPDATE agent_threads SET parent_turn_id = ? WHERE thread_id = ?",
              event.parentTurnId,
              thread.thread_id,
            ),
          );
        }
        return;
      }
      recordAgentChange(db, { ...change, kind: startedKind }, () =>
        db.run(
          `UPDATE agent_threads SET
             status = 'running', attempt_generation = ?, execution_json = ?,
             workspace = COALESCE(workspace, ?),
             origin_delivery_ack_at = NULL, result_json = NULL, error_message = NULL,
             updated_at = MAX(updated_at, ?)
           WHERE thread_id = ?`,
          event.attemptGeneration,
          JSON.stringify(event.execution),
          isAgentWorkspaceSize(event.workspace) ? event.workspace : null,
          event.createdAt,
          thread.thread_id,
        ),
      );
      if (jobs) armLiveness(jobs, { ...thread, attempt_generation: event.attemptGeneration }, event.createdAt + LIVENESS_EVERY_MS);
      return;
    }
    case "thread.idle": {
      const thread = readThread(db, event.threadId);
      if (!thread || thread.status !== "running") return;
      const last = threadIdleOf(thread);
      if (last && last.at >= event.at) return;
      const marker = JSON.stringify({
        idle: event.idle,
        attempt: thread.attempt_generation,
        at: event.at,
        ...(event.idle && event.waitingFor !== undefined ? { waitingFor: event.waitingFor } : {}),
        ...(event.idle && event.wakers ? { wakers: event.wakers } : {}),
      });
      if (!event.idle && !last?.idle) {
        db.run("UPDATE agent_threads SET idle_json = ? WHERE thread_id = ?", marker, thread.thread_id);
        return;
      }
      recordAgentChange(
        db,
        {
          threadId: thread.thread_id,
          kind: event.idle ? "idle" : "busy",
          key: ownerEventKey(event),
          source: `${thread.harness ?? "cloud"}:${thread.conversation_id}`,
          ...(event.idle && event.waitingFor ? { detail: { waitingFor: event.waitingFor } } : {}),
          now: event.at,
        },
        () => db.run("UPDATE agent_threads SET idle_json = ? WHERE thread_id = ?", marker, thread.thread_id),
      );
      return;
    }
    case "thread.completed": {
      // Outbox delivery is at least once. A waiting thread is still eligible for
      // completion, so fence the replay before account rotation or hold backoff.
      if (db.one("SELECT 1 FROM agent_events WHERE event_key = ?", ownerEventKey(event))) return;
      const thread = readThread(db, event.threadId);
      if (!thread) return;
      const refused =
        event.conversationId !== undefined && thread.conversation_id !== event.conversationId
          ? "conversation"
          : thread.owner_generation !== null && thread.owner_generation !== event.ownerGeneration
            ? "owner_generation"
            : event.attemptGeneration < thread.attempt_generation
              ? "superseded_attempt"
              : null;
      if (refused) {
        appendAgentEvent(db, {
          key: `terminal_ignored:${ownerEventKey(event)}`,
          kind: "terminal_ignored",
          source: `${thread.harness ?? "cloud"}:${event.conversationId ?? thread.conversation_id}`,
          threadId: thread.thread_id,
          conversationId: thread.conversation_id,
          turnId: event.turnId,
          attemptGeneration: event.attemptGeneration,
          status: thread.status,
          outcome: agentAttemptOutcomeOf({ status: event.status }),
          detail: { reason: refused, threadAttemptGeneration: thread.attempt_generation },
          createdAt: event.completedAt,
        });
        return;
      }
      if (
        event.attemptGeneration === thread.attempt_generation &&
        !ACTIVE_STATUSES.has(thread.status) &&
        thread.status !== "waiting_for_user"
      ) {
        return;
      }
      const ended =
        event.status === "waiting_for_user"
          ? event.status
          : agentThreadTerminalStatus(event.status);
      const resultJson = event.resultJson;
      const limit =
        ended === "failed" && jobs && threadExecutor(thread).kind === "cloud"
          ? claudeUsageLimitOf(event.errorMessage ?? "")
          : null;
      const rotation = limit && !limit.monthly && thread.execution_json &&
        parseCloudExecutionSelection(JSON.parse(thread.execution_json))?.engine === "anthropic"
        ? noteCloudClaudeLimit(
            db,
            jobs!,
            event.errorMessage ?? "",
            limit.resetsAt ?? event.completedAt + USAGE_LIMIT_UNKNOWN_RESET_HOLD_MS,
            event.completedAt,
          )
        : null;
      const heldLimit = rotation && !rotation.retry ? { resetsAt: rotation.until } : limit;
      const status = limit ? "waiting_for_user" : ended;
      const errorMessage = heldLimit
        ? rotation?.retry
          ? "Continuing on another Claude account."
          : limitedPlanOf(thread) === "ChatGPT" ? CHATGPT_LIMIT_HOLD_MESSAGE : usageLimitHoldMessage(heldLimit)
        : status === "canceled"
          ? endedError({ status: event.status, errorMessage: event.errorMessage ?? null })
          : event.errorMessage;
      const hold = heldLimit && jobs
        ? holdAgentForUsageLimit(
            db, jobs, effects, { ...thread, attempt_generation: event.attemptGeneration },
            heldLimit, event.completedAt, rotation?.retry === true,
          )
        : null;
      if (rotation?.retry) console.info(JSON.stringify({ event: "claude_cloud_limit_failover", turnId: event.turnId }));
      // A hosted Pi run ends with an inner run id, not the outer dispatch id
      // recorded by turn.started. Close the matching attempt as well, in the
      // same ledger change. A separate turn.event may already have done it.
      const dispatched = status === "waiting_for_user" ? null : db.one<{ turn_id: string }>(
        `SELECT turn_id FROM agent_turns WHERE thread_id = ? AND attempt_generation = ?
           AND status IN ('running', 'waiting_for_user') ORDER BY created_at DESC LIMIT 1`,
        thread.thread_id,
        event.attemptGeneration,
      );
      recordAgentChange(
        db,
        {
          threadId: thread.thread_id,
          ...(dispatched ? { turnId: dispatched.turn_id } : {}),
          kind: status === "waiting_for_user" ? "waiting_for_user" : endedKind,
          key: ownerEventKey(event),
          source: `${thread.harness ?? "cloud"}:${thread.conversation_id}`,
          ...(status !== "waiting_for_user" ? { outcome: status } : {}),
          detail: { turnId: event.turnId, ...(limit ? { claudeUsageLimit: limit.resetsAt ?? null } : {}) },
          now: event.completedAt,
        },
        () => {
          if (dispatched) {
            db.run(
              "UPDATE agent_turns SET status = ?, updated_at = MAX(updated_at, ?) WHERE turn_id = ?",
              status,
              event.completedAt,
              dispatched.turn_id,
            );
          }
          db.run(
            `UPDATE agent_threads SET status = ?, attempt_generation = ?, result_json = ?, error_message = ?,
               hold_reason = ?, hold_until = ?, updated_at = MAX(updated_at + 1, ?)
             WHERE thread_id = ?`,
            status,
            event.attemptGeneration,
            resultJson ?? null,
            status === "completed" ? null : (errorMessage ?? null),
            hold?.reason ?? null,
            hold?.until ?? null,
            event.completedAt,
            thread.thread_id,
          );
        },
      );
      const journalConversation =
        thread.origin_device_id !== null && thread.parent_thread_id === null && status !== "waiting_for_user"
          ? journalConversationOf(db, thread)
          : null;
      if (journalConversation && thread.owner_generation && status !== "waiting_for_user") {
        effects.cards.push({
          conversationId: journalConversation,
          ownerGeneration: thread.owner_generation,
          ...agentLifecycleCard(
            { ...thread, attempt_generation: event.attemptGeneration },
            status === "completed" && resultWaitingFor(resultJson)
              ? { kind: "waiting", waitingFor: resultWaitingFor(resultJson)! }
              : { kind: status, text: status === "completed" ? null : errorMessage },
          ),
        });
      }
      if (event.status === "completed" && thread.origin_device_id === null) {
        const files = threadOutputFiles(db, thread.thread_id);
        if (files.length > 0) {
          effects.cards.push({
            conversationId: thread.conversation_id,
            ownerGeneration: event.ownerGeneration,
            sourceTurnId: thread.parent_turn_id ?? event.turnId,
            card: { type: "files", files },
          });
        }
      }
      return;
    }
  }
};

const conversationThreadRows = (
  db: OwnerDbReader,
  conversationId: string,
  filter: string,
  limit: number,
): ThreadCard[] => {
  const rows = new Map<string, ThreadCard>();
  for (const column of ["conversation_id", "origin_conversation_id"] as const) {
    for (const row of db.all<ThreadCard>(
      `SELECT ${CARD_COLUMNS},result_json,error_message FROM agent_threads WHERE ${column} = ?${filter}
        ORDER BY updated_at DESC, thread_id DESC LIMIT ?`,
      conversationId,
      limit,
    )) {
      rows.set(row.thread_id, row);
    }
  }
  return [...rows.values()]
    .sort((a, b) =>
      b.updated_at - a.updated_at || (a.thread_id < b.thread_id ? 1 : a.thread_id > b.thread_id ? -1 : 0),
    )
    .slice(0, limit);
};

/** conversationThreadRows' threads (the same ones, in the same order) with only their ids read. */
const conversationThreadLinks = (db: OwnerDbReader, conversationId: string, limit: number): AgentThreadLink[] => {
  const rows = new Map<string, { thread_id: string; parent_thread_id: string | null; updated_at: number }>();
  for (const column of ["conversation_id", "origin_conversation_id"] as const) {
    for (const row of db.all<{ thread_id: string; parent_thread_id: string | null; updated_at: number }>(
      `SELECT thread_id, parent_thread_id, updated_at FROM agent_threads WHERE ${column} = ?
        ORDER BY updated_at DESC, thread_id DESC LIMIT ?`,
      conversationId,
      limit,
    )) {
      rows.set(row.thread_id, row);
    }
  }
  return [...rows.values()]
    .sort((a, b) =>
      b.updated_at - a.updated_at || (a.thread_id < b.thread_id ? 1 : a.thread_id > b.thread_id ? -1 : 0),
    )
    .slice(0, limit)
    .map((row) => (row.parent_thread_id !== null ? { threadId: row.thread_id, parentThreadId: row.parent_thread_id } : { threadId: row.thread_id }));
};

const presentedSummary = (
  db: OwnerDbReader,
  row: ThreadCard,
  ownerId: string,
  resolvedDevices?: Map<string, string>,
): AgentThreadSummary => {
  const deviceId = threadDeviceId(row);
  let runsOnDeviceId: string | undefined;
  if (deviceId) {
    runsOnDeviceId = resolvedDevices?.get(deviceId);
    if (runsOnDeviceId === undefined) {
      runsOnDeviceId = resolveCurrentDeviceId(db, deviceId);
      resolvedDevices?.set(deviceId, runsOnDeviceId);
    }
  }
  const presented = {
    ...summary(row, ownerId),
    ...(runsOnDeviceId ? { runsOnDeviceId } : {}),
  };
  if (endedWaiting(row)) return { ...presented, status: "waiting" };
  const idle = row.status === "running" ? threadIdleWaitOf(row) : undefined;
  return idle ? { ...presented, waitingFor: idle.waitingFor, ...(idle.wakers ? { wakers: idle.wakers } : {}) } : presented;
};

const boundedPage = (ctx: OwnerViewContext, args: AgentThreadViews["agentThreads.forConversation"]["args"]) => {
  const page = listPage(ctx, args, args.limit ?? 30);
  return page?.then(({cards, ...info}) => {
    const resolvedDevices = new Map<string, string>();
    const threads = cards.map(({row, deferred}) => {
      const value = presentedSummary(ctx.db, row, ctx.ownerId, resolvedDevices);
      return deferred ? {...value, resultDeferred: true as const} : value;
    });
    return {threads, ...info};
  });
};

const runningThreads = (db: OwnerDbReader, ownerId: string, conversationId: string): AgentThreadSummary[] => {
  const live = conversationThreadRows(
    db,
    conversationId,
    ` AND status IN ${LIVE_ROWS_SQL}`,
    RUNNING_AGENT_THREADS_LIMIT,
  );
  const resolvedDevices = new Map<string, string>();
  return live.map((row) => presentedSummary(db, row, ownerId, resolvedDevices));
};

const id = (max = 128) => string({ min: 1, max });
const generation = id(512);

const cloudHandoffParser = object({
  ownerGeneration: generation,
  handoffId: id(),
  threadId: id(),
  conversationId: id(),
  targetDeviceId: id(256),
  prompt: string({ max: AGENT_PROMPT_MAX_CHARS }),
  model: optional(string({ max: 256 })),
  cwd: optional(string({ max: 4_096 })),
  scheduled: optional(literal(true)),
});
const settleMoveParser = object({ ownerGeneration: generation, moveId: id(), threadId: id(256) });
const moveParser = object({
  ownerGeneration: generation,
  moveId: id(),
  conversationId: id(),
  threadId: id(256),
  targetDeviceId: id(256),
  prompt: string({ max: AGENT_PROMPT_MAX_CHARS }),
  requesterThreadId: optional(id(256)),
  execution: optional(executionParser),
  model: optional(string({ max: 200 })),
});
const origin = { originDeviceId: id(256), originConversationId: id(256) };
const senderParser = object({ threadId: id(256), label: string({ max: 2_000 }) });
const messageParser = object({
  ownerGeneration: generation,
  messageId: id(),
  to: id(256),
  text: string({ max: AGENT_MESSAGE_MAX_CHARS * 2 }),
  from: senderParser,
  framed: optional(boolean()),
  model: optional(string({ max: 200 })),
});
const stopParser = object({
  ownerGeneration: generation,
  conversationId: id(256),
  threadId: id(256),
  controlRequestId: id(),
  requesterThreadId: optional(id(256)),
});

const controlParser: Parser<ControlArgs> = (value, path = "") => {
  const base = object({
    ownerGeneration: generation,
    conversationId: id(256),
    threadId: id(256),
    commandId: id(),
    command: object({
      kind: literal("message", "resume", "stop", "pause"),
      text: optional(string({ max: AGENT_MESSAGE_MAX_CHARS * 2 })),
      from: optional(senderParser),
    }),
  })(value, path);
  const { kind, text, from } = base.command;
  if (kind === "stop" || kind === "pause") return { ...base, command: { kind: "stop" } };
  if (!from) throw new RpcError("BAD_REQUEST", `${path || "args"}.command.from is required.`);
  if (kind === "message") {
    if (text === undefined) throw new RpcError("BAD_REQUEST", `${path || "args"}.command.text is required.`);
    return { ...base, command: { kind, text, from } };
  }
  return { ...base, command: { kind, from, ...(text !== undefined ? { text } : {}) } };
};

export const agentThreadsDomain = {
  name: "agent-threads",
  migrations: [
    AGENT_THREADS_MIGRATION,
    {
      id: "agent-threads.2-dispatch-prompts",
      statements: [
        "CREATE TABLE agent_dispatch_prompts (turn_id TEXT PRIMARY KEY, prompt TEXT NOT NULL)",
      ],
    },
    AGENT_THREADS_DROP_WORKSPACE_FORK_MIGRATION,
    AGENT_THREADS_DEVICE_EXECUTOR_MIGRATION,
    AGENT_THREADS_REQUESTED_MODEL_MIGRATION,
    {
      id: "agent-threads.3-dispatch-attachments",
      statements: [
        "ALTER TABLE agent_dispatch_prompts ADD COLUMN attachments TEXT",
      ],
    },
    {
      id: "agent-threads.6-agent-messages",
      statements: [
        `CREATE INDEX agent_threads_origin_conversation
           ON agent_threads (origin_conversation_id, updated_at DESC)
           WHERE origin_conversation_id IS NOT NULL`,
        `CREATE TABLE agent_message_receipts (
           message_id TEXT PRIMARY KEY,
           fingerprint TEXT NOT NULL,
           result_json TEXT NOT NULL,
           created_at INTEGER NOT NULL
         )`,
        "CREATE INDEX agent_message_receipts_created ON agent_message_receipts (created_at)",
      ],
    },
    {
      id: "agent-threads.7-device-messages",
      statements: [
        `CREATE TABLE agent_device_messages (
           message_id TEXT PRIMARY KEY,
           device_id TEXT NOT NULL,
           thread_id TEXT NOT NULL,
           owner_generation TEXT NOT NULL,
           text TEXT NOT NULL,
           created_at INTEGER NOT NULL,
           attempts INTEGER NOT NULL DEFAULT 0,
           delivered_at INTEGER,
           outcome TEXT
         )`,
        "CREATE INDEX agent_device_messages_created ON agent_device_messages (created_at)",
      ],
    },
    {
      id: "agent-threads.8-device-commands",
      statements: [
        "ALTER TABLE agent_device_messages ADD COLUMN kind TEXT NOT NULL DEFAULT 'message'",
        "CREATE INDEX agent_device_messages_thread ON agent_device_messages (thread_id, kind) WHERE delivered_at IS NULL",
      ],
    },
    AGENT_THREADS_HARNESS_MIGRATION,
    AGENT_COMMANDS_MIGRATION,
    {
      id: "agent-threads.11-live-indexes",
      statements: [
        `CREATE INDEX agent_threads_live_conversation
           ON agent_threads (conversation_id, updated_at DESC)
           WHERE status IN ${LIVE_STATUSES_SQL}`,
        `CREATE INDEX agent_threads_live_origin_conversation
           ON agent_threads (origin_conversation_id, updated_at DESC)
           WHERE status IN ${LIVE_STATUSES_SQL}`,
        `CREATE INDEX agent_threads_executor_conversation
           ON agent_threads (conversation_id) WHERE executor_device_id IS NOT NULL`,
        `CREATE INDEX agent_threads_executor_origin_conversation
           ON agent_threads (origin_conversation_id) WHERE executor_device_id IS NOT NULL`,
        `CREATE INDEX agent_threads_executor_updated
           ON agent_threads (updated_at DESC) WHERE executor_device_id IS NOT NULL`,
      ],
    },
    {
      id: "agent-threads.12-usage-limit-backoff",
      statements: [
        `CREATE TABLE usage_limit_backoff (
           hold_key TEXT PRIMARY KEY,
           holds INTEGER NOT NULL,
           last_hold_at INTEGER NOT NULL
         )`,
      ],
    },
    {
      id: "agent-threads.13-dispatch-workspace",
      statements: [
        "ALTER TABLE agent_dispatch_prompts ADD COLUMN workspace TEXT",
      ],
    },
    {
      id: "agent-threads.14-usage-limit-pauses",
      statements: [
        `CREATE TABLE usage_limit_pauses (
           conversation_id TEXT NOT NULL,
           hold_key TEXT NOT NULL,
           thread_id TEXT,
           device_id TEXT,
           owner_generation TEXT NOT NULL,
           until INTEGER,
           monthly INTEGER NOT NULL DEFAULT 0,
           created_at INTEGER NOT NULL,
           PRIMARY KEY (conversation_id, hold_key)
         )`,
        "CREATE INDEX usage_limit_pauses_thread ON usage_limit_pauses (thread_id) WHERE thread_id IS NOT NULL",
      ],
    },
    {
      id: "agent-threads.15-liveness",
      statements: [
        `INSERT OR IGNORE INTO owner_jobs (id, kind, run_at, payload, attempts)
         SELECT 'liveness:' || thread_id, '${LIVENESS_JOB}', CAST(strftime('%s', 'now') AS INTEGER) * 1000,
                json_object('threadId', thread_id, 'attemptGeneration', attempt_generation), 0
           FROM agent_threads
          WHERE status = 'running' AND executor_device_id IS NULL AND placement <> 'computer'`,
      ],
    },
    {
      id: "agent-threads.16-holds",
      statements: [
        "UPDATE agent_threads SET status = 'running' WHERE status = 'resuming'",
        "ALTER TABLE agent_threads ADD COLUMN hold_reason TEXT CHECK (hold_reason IN ('usage_limit', 'usage_limit_monthly'))",
        "ALTER TABLE agent_threads ADD COLUMN hold_until INTEGER",
        `UPDATE agent_threads
            SET hold_reason = CASE WHEN error_message LIKE '%monthly spend limit%' THEN 'usage_limit_monthly' ELSE 'usage_limit' END,
                hold_until = COALESCE(
                  (SELECT run_at FROM owner_jobs WHERE id = 'usage-limit:agent:' || agent_threads.thread_id),
                  CAST(strftime('%s', 'now') AS INTEGER) * 1000 + ${USAGE_LIMIT_MONTHLY_HOLD_MS})
          WHERE status = 'waiting_for_user' AND error_message LIKE '${USAGE_LIMIT_HOLD_PREFIX}%'`,
        `INSERT OR IGNORE INTO owner_jobs (id, kind, run_at, payload, attempts)
         SELECT 'usage-limit:agent:' || thread_id, '${USAGE_LIMIT_AGENT_JOB}',
                CASE hold_reason WHEN 'usage_limit_monthly' THEN hold_until ELSE CAST(strftime('%s', 'now') AS INTEGER) * 1000 END,
                json_object('threadId', thread_id, 'attemptGeneration', attempt_generation), 0
           FROM agent_threads WHERE hold_reason IS NOT NULL AND status = 'waiting_for_user'`,
        `UPDATE agent_threads
            SET hold_reason = (SELECT CASE WHEN p.monthly = 1 THEN 'usage_limit_monthly' ELSE 'usage_limit' END
                                 FROM usage_limit_pauses p WHERE p.thread_id = agent_threads.thread_id AND p.device_id IS NOT NULL),
                hold_until = (SELECT p.until FROM usage_limit_pauses p
                               WHERE p.thread_id = agent_threads.thread_id AND p.device_id IS NOT NULL)
          WHERE status = 'running'
            AND thread_id IN (SELECT thread_id FROM usage_limit_pauses WHERE thread_id IS NOT NULL AND device_id IS NOT NULL)`,
        "DELETE FROM usage_limit_pauses WHERE hold_key <> ''",
        `CREATE TRIGGER agent_threads_hold_ends AFTER UPDATE OF status, attempt_generation ON agent_threads
           WHEN OLD.hold_reason IS NOT NULL AND NEW.hold_reason IS OLD.hold_reason
             AND (NEW.status IS NOT OLD.status OR NEW.attempt_generation IS NOT OLD.attempt_generation)
         BEGIN
           UPDATE agent_threads SET hold_reason = NULL, hold_until = NULL WHERE thread_id = NEW.thread_id;
         END`,
      ],
    },
    AGENT_HOSTED_TURNS_MIGRATION,
    {
      id: "agent-threads.18-idle",
      statements: ["ALTER TABLE agent_threads ADD COLUMN idle_json TEXT"],
    },
    {
      id: "agent-threads.19-computer-running-index",
      statements: [
        `CREATE INDEX agent_threads_computer_running
           ON agent_threads (origin_device_id, owner_generation, updated_at DESC)
           WHERE placement = 'computer' AND executor_device_id IS NULL AND status = 'running'`,
      ],
    },
    {
      id: "agent-threads.20-command-offers",
      statements: [
        "ALTER TABLE agent_commands ADD COLUMN offered_attempt INTEGER",
        "CREATE INDEX agent_commands_offered ON agent_commands (thread_id) WHERE state = 'offered'",
      ],
    },
    {
      id: "agent-threads.21-move-fences",
      writerFloor: 1,
      statements: [
        `CREATE TABLE agent_move_fences (
           move_id TEXT PRIMARY KEY,
           thread_id TEXT NOT NULL,
           created_at INTEGER NOT NULL
         )`,
        "CREATE INDEX agent_move_fences_created ON agent_move_fences (created_at)",
      ],
    },
    {
      id: "agent-threads.22-stop-members",
      statements: [
        `CREATE TABLE agent_stop_members (
           stop_id TEXT NOT NULL,
           thread_id TEXT NOT NULL,
           parent_thread_id TEXT,
           command_id TEXT NOT NULL,
           state TEXT NOT NULL,
           detail TEXT,
           created_at INTEGER NOT NULL,
           PRIMARY KEY (stop_id, thread_id)
         )`,
        `INSERT OR IGNORE INTO agent_stop_members (stop_id, thread_id, parent_thread_id, command_id, state, detail, created_at)
           SELECT substr(c.command_id, 1, instr(c.command_id, '>') - 1), c.thread_id, t.parent_thread_id, c.command_id, 'sent', NULL, c.created_at
             FROM agent_commands c LEFT JOIN agent_threads t ON t.thread_id = c.thread_id
            WHERE c.kind = 'stop' AND instr(c.command_id, '>') > 0`,
      ],
    },
    {
      id: "agent-threads.23-stop-fences",
      statements: [
        `CREATE TABLE agent_stop_fences (
           stop_id TEXT PRIMARY KEY,
           thread_id TEXT NOT NULL,
           created_at INTEGER NOT NULL,
           closed_at INTEGER
         )`,
        "CREATE INDEX agent_stop_fences_thread ON agent_stop_fences (thread_id, created_at)",
      ],
    },
    {
      id: "agent-threads.24-live-input",
      statements: [
        "CREATE INDEX IF NOT EXISTS agent_commands_live_input ON agent_commands (thread_id, kind) WHERE state IN ('pending', 'offered')",
      ],
    },
    {
      id: "agent-threads.25-workspace",
      statements: ["ALTER TABLE agent_threads ADD COLUMN workspace TEXT"],
    },
    {
      id: "agent-threads.26-message-senders",
      statements: ["CREATE INDEX agent_commands_message_source ON agent_commands (source, created_at) WHERE kind = 'message'"],
    },
    {
      id: "agent-threads.27-claude-model-switches",
      statements: [
        "ALTER TABLE usage_limit_pauses ADD COLUMN account_key TEXT",
        "ALTER TABLE usage_limit_pauses ADD COLUMN choice_json TEXT",
        `CREATE TABLE claude_model_switches (account_key TEXT NOT NULL, limited TEXT NOT NULL, until INTEGER NOT NULL,
           choice_json TEXT NOT NULL, PRIMARY KEY (account_key, limited))`,
      ],
    },
    AGENT_THREADS_SCHEDULED_MIGRATION,
    AGENT_THREADS_OWES_STARTER_MIGRATION,
    STARTER_DEBT_MIGRATION,
    STARTER_CUT_MIGRATION,
    {
      id: "agent-threads.32-settle-old-dispatches",
      statements: [
        `INSERT OR IGNORE INTO owner_jobs (id, kind, run_at, payload, attempts)
         SELECT '${SETTLE_DISPATCH_JOB}', '${SETTLE_DISPATCH_JOB}', 0,
                json_object('after', 0, 'through', rowid), 0
           FROM agent_turns ORDER BY rowid DESC LIMIT 1`,
      ],
    },
  ],
  calls: {
    "agentThreads.directory": {
      scope: "owner",
      parse: object({
        conversationId: id(256),
        threadIds: optional(array(id(256), { max: DIRECTORY_THREAD_IDS_MAX })),
      }),
      handler: agentDirectory,
    },
    "agentThreads.message": {
      scope: "owner",
      parse: messageParser,
      handler: messageAgent,
    },
    "agentThreads.stop": {
      scope: "owner",
      parse: stopParser,
      handler: stopAgent,
    },
    "agentThreads.control": {
      scope: "owner",
      parse: controlParser,
      handler: controlRequest,
    },
    "agentThreads.spawnFromDesktop": {
      scope: "owner",
      parse: object({
        ...origin,
        ownerGeneration: generation,
        clientMsgId: id(64),
        description: string({ max: 2_000 }),
        prompt: string({ max: AGENT_PROMPT_MAX_CHARS }),
        conversationId: optional(id()),
        execution: optional(executionParser),
        targetDeviceId: optional(id(256)),
        model: optional(string({ max: 256 })),
        parentThreadId: optional(id()),
        workspace: optional(literal(...AGENT_WORKSPACE_SIZES)),
      }),
      handler: spawnFromDesktop,
    },
    "agentThreads.handoff": {
      scope: "owner",
      parse: object({
        ownerGeneration: generation,
        handoffId: id(),
        threadId: id(),
        conversationId: id(),
        fromDeviceId: id(256),
        targetDeviceId: id(256),
        prompt: string({ max: AGENT_PROMPT_MAX_CHARS }),
        model: optional(string({ max: 256 })),
        cwd: optional(string({ max: 4_096 })),
        execution: optional(executionParser),
        scheduled: optional(literal(true)),
        starterDebt: optional(literal("owed", "settled")),
        starterAnswered: optional(array(string({ min: 1, max: 256 }), { max: 200 })),
      }),
      handler: handoffThread,
    },
    "agentThreads.move": {
      scope: "owner",
      parse: moveParser,
      handler: moveFromOutside,
    },
    "agentThreads.settleMove": {
      scope: "owner",
      parse: settleMoveParser,
      handler: settleMove,
    },
    "computerThreads.start": {
      scope: "owner",
      parse: object({
        threadId: id(),
        ownerGeneration: generation,
        conversationId: id(),
        originDeviceId: id(256),
        description: string({ max: 1_000 }),
        agentType: string({ min: 1, max: 100 }),
        attemptGeneration: number({ int: true, min: 1 }),
        parentThreadId: optional(id()),
        scheduled: optional(literal(true)),
      }),
      handler: startComputerThread,
    },
    "computerThreads.complete": {
      scope: "owner",
      parse: object({
        threadId: id(),
        ownerGeneration: generation,
        originDeviceId: id(256),
        attemptGeneration: number({ int: true, min: 1 }),
        status: literal("completed", "failed", "canceled", "paused"),
        result: optional(string({ max: AGENT_REPORT_MAX_CHARS + AGENT_REPORT_NOTE_MAX_CHARS })),
        error: optional(string({ max: AGENT_REPORT_MAX_CHARS + AGENT_REPORT_NOTE_MAX_CHARS })),
        waitingFor: optional(string({ max: 1_000 })),
        wakers: optional(array(string({ max: WAKER_MAX_CHARS }), { max: WAKERS_MAX })),
        done: optional(literal(true)),
        finished: optional(literal(true)),
      }),
      handler: completeComputerThread,
    },
    "computerThreads.cancel": {
      scope: "owner",
      parse: object({
        threadId: id(),
        ownerGeneration: generation,
        originDeviceId: id(256),
        attemptGeneration: number({ int: true, min: 1 }),
        reason: optional(string({ max: 2_000 })),
      }),
      handler: cancelComputerThread,
    },
    "computerThreads.get": {
      scope: "owner",
      parse: object({ threadId: id(), originDeviceId: id(256), ownerGeneration: generation }),
      handler: async (ctx, args) => {
        await assertGeneration(ctx, args.ownerGeneration);
        const row = readComputerThread(ctx.db, args);
        return row ? computerRecord(row) : null;
      },
    },
    "usageLimits.note": {
      scope: "owner",
      parse: object({
        conversationId: id(256),
        ownerGeneration: generation,
        originDeviceId: id(256),
        holdId: id(),
        state: literal("held", "resumed"),
        threadId: optional(id()),
        until: optional(number({ int: true, min: 0 })),
        monthly: optional(boolean()),
        offer: optional(object({ plan: string({ min: 1, max: 80 }), limited: string({ min: 1, max: 80 }), switchTo: string({ min: 1, max: 80 }) })),
      }),
      handler: noteUsageLimit,
    },
    "usageLimits.resume": {
      scope: "owner",
      parse: object({ conversationId: id(256), requestId: id(), switch: optional(literal(true)) }),
      handler: resumeUsageLimit,
    },
    "safeguards.resolve": {
      scope: "owner",
      parse: object({
        conversationId: id(256),
        action: literal("remove", "switch", "clear"),
        requestId: id(),
      }),
      handler: resolveSafeguard,
    },
    "agentThreads.invariants": {
      scope: "owner",
      parse: object({ days: optional(number({ int: true, min: 1, max: 90 })) }),
      handler: (ctx, args) => agentInvariants(ctx.db, ctx.now, args.days ?? 7),
    },
    "computerThreads.running": {
      scope: "owner",
      parse: object({ originDeviceId: id(256), ownerGeneration: generation }),
      handler: async (ctx, args) => {
        await assertGeneration(ctx, args.ownerGeneration);
        return ctx.db
          .all<Pick<ThreadRow, "thread_id" | "conversation_id" | "attempt_generation">>(
            `SELECT thread_id, conversation_id, attempt_generation FROM agent_threads
              WHERE placement = 'computer' AND executor_device_id IS NULL AND origin_device_id = ?
                AND owner_generation = ? AND status = 'running'
              ORDER BY updated_at DESC LIMIT ?`,
            args.originDeviceId,
            args.ownerGeneration,
            RUNNING_AGENT_THREADS_LIMIT,
          )
          .map((row) => ({
            threadId: row.thread_id,
            conversationId: row.conversation_id,
            attemptGeneration: row.attempt_generation,
          }));
      },
    },
  },
  views: {
    "agentThreads.running": {
      parse: object({ conversationId: id() }),
      key: "threadId",
      tables: ["agent_threads", "device_successors"],
      scopes: (args) => [{ table: "agent_threads", key: `conv:${args.conversationId}` }],
      read: (ctx, args) => runningThreads(ctx.db, ctx.ownerId, args.conversationId),
    },
    "agentThreads.forConversation": {
      readAsync: boundedPage,
      parse: object({
        fullResults: optional(literal(true)),
        before: optional(object({updatedAt: number({int: true}), threadId: id(256)})),
        conversationId: id(),
        limit: optional(number({ int: true, min: 1, max: CONVERSATION_AGENT_THREADS_MAX })),
      }),
      tables: ["agent_threads", "device_successors"],
      scopes: (args) => [{ table: "agent_threads", key: `conv:${args.conversationId}` }],
      read: (ctx, args) => {
        const limit = args.limit ?? 30;
        const rows = conversationThreadRows(ctx.db, args.conversationId, "", limit + 1);
        const resolvedDevices = new Map<string, string>();
        return {
          threads: rows.slice(0, limit).map((row) => presentedSummary(ctx.db, row, ctx.ownerId, resolvedDevices)),
          hasMore: rows.length > limit,
        };
      },
    },
    "agentThreads.recent": {
      readAsync: (ctx, args) => boundedPage(ctx, args)?.then(({threads}) => threads),
      parse: object({
        conversationId: id(),
        limit: number({ int: true, min: 1, max: CONVERSATION_AGENT_THREADS_MAX + 1 }),
      }),
      key: "threadId",
      tables: ["agent_threads", "device_successors"],
      scopes: (args) => [{ table: "agent_threads", key: `conv:${args.conversationId}` }],
      read: (ctx, args) => {
        const resolvedDevices = new Map<string, string>();
        return conversationThreadRows(ctx.db, args.conversationId, "", args.limit).map((row) =>
          presentedSummary(ctx.db, row, ctx.ownerId, resolvedDevices),
        );
      },
    },
    "agentThreads.links": {
      readAsync: (ctx, args) => listLinks(ctx, args, args.limit ?? CONVERSATION_AGENT_THREADS_MAX),
      parse: object({
        conversationId: id(),
        limit: optional(number({ int: true, min: 1, max: CONVERSATION_AGENT_THREADS_MAX })),
      }),
      key: "threadId",
      tables: ["agent_threads"],
      scopes: (args) => [{ table: "agent_threads", key: `conv:${args.conversationId}` }],
      read: (ctx, args) => conversationThreadLinks(ctx.db, args.conversationId, args.limit ?? CONVERSATION_AGENT_THREADS_MAX),
    },
    "agentThreads.get": {
      readAsync: (ctx, args) => {
        const resolved = isPlacementThreadId(args.threadId) ? placementAliasThreadId(ctx.db, args.threadId, args.conversationId) : null;
        return getCard(ctx, args, resolved)?.then((row) => row ? presentedSummary(ctx.db, row, ctx.ownerId) : null);
      },
      parse: object({ conversationId: id(), threadId: id() }),
      tables: ["agent_threads", "device_successors"],
      scopes: (args) => [
        {
          table: "agent_threads",
          key: isPlacementThreadId(args.threadId) ? `conv:${args.conversationId}` : `thread:${args.threadId}`,
        },
      ],
      read: (ctx, args) => {
        const row = readConversationThread(ctx.db, args.conversationId, args.threadId);
        return row &&
          (row.conversation_id === args.conversationId || row.origin_conversation_id === args.conversationId)
          ? presentedSummary(ctx.db, row, ctx.ownerId)
          : null;
      },
    },
  },
  internal: {
    "agentThreads.holdForUsageLimit": holdConversationForUsageLimit,
    "agentThreads.releaseUsageLimitHold": releaseConversationHold,
    "agentThreads.spawnOnDevice": spawnOnDeviceForCloud,
    "agentThreads.deviceThread": deviceThreadForCloud,
    "agentThreads.continueOnDevice": continueDeviceForCloud,
    "agentThreads.cancelOnDevice": cancelDeviceForCloud,
    "agentThreads.deviceSettled": deviceSettled,
    "agentThreads.admitted": admitCommands,
    "agentThreads.chatMessage": chatMessage,
    "agentThreads.switchOwnModel": switchOwnModel,
    "agentThreads.invariants": (ctx, raw) =>
      agentInvariants(ctx.db, ctx.now, object({ days: optional(number({ int: true, min: 1, max: 90 })) })(raw ?? {}).days ?? 7),
    "agentThreads.cloudHandoff": async (ctx, raw) =>
      await moveThread(ctx, { ...cloudHandoffParser(raw), from: { kind: "cloud" } }),
    "agentThreads.cloudSettleMove": async (ctx, raw) => await settleMove(ctx, settleMoveParser(raw)),
    "agentThreads.directory": async (ctx, raw) =>
      await agentDirectory(
        ctx,
        object({
          ownerGeneration: generation,
          conversationId: id(256),
          threadIds: optional(array(id(256), { max: DIRECTORY_THREAD_IDS_MAX })),
        })(raw),
      ),
    "agentThreads.message": async (ctx, raw) => await messageAgent(ctx, messageParser(raw)),
    "agentThreads.taskMessage": async (ctx, raw) =>
      await taskMessage(
        ctx,
        object({
          ownerGeneration: generation,
          threadId: id(256),
          messageId: id(),
          to: id(256),
          text: optional(string({ max: AGENT_MESSAGE_MAX_CHARS * 2 })),
          done: optional(boolean()),
          turnId: optional(id(256)),
          consumed: optional(array(string({ min: 1, max: 256 }), { max: 200 })),
        })(raw),
      ),
    "agentThreads.taskWakers": async (ctx, raw) =>
      taskWakers(
        ctx,
        object({
          ownerGeneration: generation,
          threadId: id(256),
          teammates: optional(array(id(256), { max: 16 })),
          turnId: optional(id(256)),
        })(raw),
      ),
    "agentThreads.backgroundWake": async (ctx, raw) =>
      await deliverBackgroundWake(
        ctx,
        object({
          ownerGeneration: generation,
          threadId: id(256),
          eventId: id(256),
          text: string({ max: AGENT_MESSAGE_MAX_CHARS * 2 }),
        })(raw),
      ),
    "agentThreads.workspaceSave": async (ctx, raw) =>
      await deliverWorkspaceSaveNotice(
        ctx,
        object({
          ownerGeneration: generation,
          threadId: id(256),
          conversationId: optional(id(256)),
          eventId: id(256),
          text: string({ max: AGENT_MESSAGE_MAX_CHARS }),
        })(raw),
      ),
    "agentThreads.move": async (ctx, raw) => await moveFromOutside(ctx, moveParser(raw)),
    "agentThreads.stop": async (ctx, raw) => await stopAgent(ctx, stopParser(raw)),
    "agentThreads.flushDeviceMessages": flushDeviceCommands,
    "agentThreads.deviceReady": deviceReady,
    "agentThreads.control": async (ctx, raw) => await controlRequest(ctx, controlParser(raw)),
    "agentThreads.statuses": async (ctx, raw) => {
      const args = object({
        ownerGeneration: generation,
        threadIds: array(id(256), { max: RUNNING_AGENT_THREADS_LIMIT }),
      })(raw);
      await assertGeneration(ctx, args.ownerGeneration);
      // Narrow PK point lookups skip large result_json blobs and avoid SQLite IN-list ephemeral rowsRead doubling.
      const seen = new Map<
        string,
        { status: string; attempt_generation: number; error_message: string | null } | null
      >();
      return args.threadIds.flatMap((threadId) => {
        let row = seen.get(threadId);
        if (row === undefined) {
          row = ctx.db.one<{ status: string; attempt_generation: number; error_message: string | null }>(
            "SELECT status, attempt_generation, error_message FROM agent_threads WHERE thread_id = ?",
            threadId,
          );
          seen.set(threadId, row);
        }
        return row
          ? [
              {
                threadId,
                status: row.status,
                attemptGeneration: row.attempt_generation,
                ...(row.error_message !== null ? { errorMessage: row.error_message } : {}),
              },
            ]
          : [];
      });
    },
    "agentThreads.runningIn": async (ctx, raw) => {
      const args = object({ ownerGeneration: generation, conversationId: id(256) })(raw);
      await assertGeneration(ctx, args.ownerGeneration);
      const matched = new Map<string, ThreadRow>();
      for (const row of ctx.db.all<ThreadRow>(
        `SELECT * FROM agent_threads
          WHERE origin_conversation_id = ?
            AND parent_thread_id IS NULL AND harness IS NULL AND status IN ${LIVE_ROWS_SQL}`,
        args.conversationId,
      )) {
        matched.set(row.thread_id, row);
      }
      for (const row of ctx.db.all<ThreadRow>(
        `SELECT * FROM agent_threads
          WHERE conversation_id = ? AND origin_conversation_id IS NULL
            AND parent_thread_id IS NULL AND harness IS NULL AND status IN ${LIVE_ROWS_SQL}`,
        args.conversationId,
      )) {
        matched.set(row.thread_id, row);
      }
      return [...matched.values()]
        .sort((a, b) => a.created_at - b.created_at)
        .slice(0, RUNNING_AGENT_THREADS_LIMIT)
        .map((row) => ({
          threadId: row.thread_id,
          description: row.description,
          agentType: row.agent_type,
          attemptGeneration: row.attempt_generation,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        }));
    },
  },
  jobs: {
    [SETTLE_DISPATCH_JOB]: {
      maxAttempts: 20,
      run: async (ctx, payload) => settleOldDispatches(ctx, payload as { after: number; through: number }),
    },
    "agentThreads.dispatch": {
      maxAttempts: 3,
      run: async (ctx, payload) => await runDispatch(ctx, payload as DispatchJob),
    },
    [COMMAND_JOB]: {
      maxAttempts: 3,
      run: async (ctx, payload) => await runCommand(ctx, payload as { messageId?: unknown }),
    },
    [DEVICE_WAIT_JOB]: {
      maxAttempts: 20,
      run: async (ctx, payload) => runDeviceWait(ctx, payload as { deviceId?: unknown; waits?: unknown }),
    },
    [MOVED_TURN_CANCEL_JOB]: {
      maxAttempts: 20,
      run: async (ctx, payload) => await cancelMovedTurn(ctx, payload),
    },
    [LIVENESS_JOB]: {
      maxAttempts: 20,
      run: async (ctx, payload) => await checkLiveness(ctx, payload),
    },
    [LATE_STOP_JOB]: {
      maxAttempts: 10,
      run: async (ctx, payload) => await stopLateChild(ctx, payload),
    },
    [USAGE_LIMIT_AGENT_JOB]: {
      maxAttempts: 10,
      run: async (ctx, payload) => await resumeAgentAfterUsageLimit(ctx, payload),
    },
    [USAGE_LIMIT_CONVERSATION_JOB]: {
      maxAttempts: USAGE_LIMIT_CONVERSATION_MAX_ATTEMPTS,
      run: async (ctx, payload) => await resumeConversationAfterUsageLimit(ctx, payload),
    },
  },
} satisfies OwnerDomain;

// Incremental live-view support for agentThreads.* views.
// On scoped single-thread writes, fetches only the changed thread rows once per flush
// (shared across all agentThreads.* views in the same flush) instead of rescanning up to 1,000 rows per view.
// A changed row can carry a 1M-character report. Rescan the bounded window
// rather than fetching a whole batch of unrelated results on a bulk update.
const INCREMENTAL_MAX_DIRTY_THREADS = 2;
const FLUSH_CACHE_THREADS_KEY = "agent_threads:rows";
const FLUSH_CACHE_DEVICES_KEY = "device_successors:resolved";

const dirtyThreadIdsFromDelta = (delta: FlushDelta): string[] | null => {
  if (delta.written === null) return null;
  if (delta.written.has("device_successors")) return null;
  if (!delta.written.has("agent_threads")) return [];
  const scopeKeys = delta.scopes.get("agent_threads");
  if (!scopeKeys) return null;
  const ids: string[] = [];
  for (const key of scopeKeys) {
    if (key.startsWith("thread:")) {
      ids.push(key.slice(7));
      if (ids.length > INCREMENTAL_MAX_DIRTY_THREADS) return null;
    }
  }
  return ids.length > 0 ? ids : null;
};

const fetchChangedThreads = (
  db: OwnerDbReader,
  delta: FlushDelta,
  threadIds: readonly string[],
): Map<string, ThreadRow | null> => {
  let cache = delta.flushCache.get(FLUSH_CACHE_THREADS_KEY) as Map<string, ThreadRow | null> | undefined;
  if (!cache) {
    cache = new Map();
    delta.flushCache.set(FLUSH_CACHE_THREADS_KEY, cache);
  }
  const missing = threadIds.filter((tid) => !cache!.has(tid));
  if (missing.length > 0) {
    for (const tid of missing) cache.set(tid, null);
    for (let i = 0; i < missing.length; i += 50) {
      const batch = missing.slice(i, i + 50);
      const placeholders = batch.map(() => "?").join(", "); // sql-binds: batched in chunks of <= 50 thread_ids
      for (const row of db.all<ThreadRow>(
        `SELECT * FROM agent_threads WHERE thread_id IN (${placeholders})`,
        ...batch,
      )) {
        cache.set(row.thread_id, row);
      }
    }
  }
  return cache;
};

const sharedResolvedDevices = (delta: FlushDelta): Map<string, string> => {
  let map = delta.flushCache.get(FLUSH_CACHE_DEVICES_KEY) as Map<string, string> | undefined;
  if (!map) {
    map = new Map();
    delta.flushCache.set(FLUSH_CACHE_DEVICES_KEY, map);
  }
  return map;
};

const compareThreadOrder = (
  a: { updatedAt: number; threadId: string },
  b: { updatedAt: number; threadId: string },
): number =>
  b.updatedAt - a.updatedAt || (a.threadId < b.threadId ? 1 : a.threadId > b.threadId ? -1 : 0);

type IncrementalLinkEntry = {
  threadId: string;
  parentThreadId: string | null;
  updatedAt: number;
};

type IncrementalLinksState = {
  byId: Map<string, IncrementalLinkEntry>;
  floor: { updatedAt: number; threadId: string } | null;
  capped: boolean;
};

const linkOutput = (entry: IncrementalLinkEntry): AgentThreadLink =>
  entry.parentThreadId !== null
    ? { threadId: entry.threadId, parentThreadId: entry.parentThreadId }
    : { threadId: entry.threadId };

registerIncrementalView<{ conversationId: string; limit?: number }, AgentThreadLink[], IncrementalLinksState>(
  "agentThreads.links",
  {
    init(ctx, args) {
      const limit = args.limit ?? CONVERSATION_AGENT_THREADS_MAX;
      const rows = new Map<string, IncrementalLinkEntry>();
      for (const column of ["conversation_id", "origin_conversation_id"] as const) {
        for (const row of ctx.db.all<{ thread_id: string; parent_thread_id: string | null; updated_at: number }>(
          `SELECT thread_id, parent_thread_id, updated_at FROM agent_threads WHERE ${column} = ?
            ORDER BY updated_at DESC, thread_id DESC LIMIT ?`,
          args.conversationId,
          limit,
        )) {
          rows.set(row.thread_id, {
            threadId: row.thread_id,
            parentThreadId: row.parent_thread_id,
            updatedAt: row.updated_at,
          });
        }
      }
      const sorted = [...rows.values()].sort(compareThreadOrder).slice(0, limit);
      const byId = new Map(sorted.map((e) => [e.threadId, e]));
      const floor = sorted.length > 0 ? { updatedAt: sorted[sorted.length - 1]!.updatedAt, threadId: sorted[sorted.length - 1]!.threadId } : null;
      return {
        value: sorted.map(linkOutput),
        state: { byId, floor, capped: sorted.length >= limit },
      };
    },
    apply(ctx, args, prev, delta) {
      const limit = args.limit ?? CONVERSATION_AGENT_THREADS_MAX;
      const dirtyIds = dirtyThreadIdsFromDelta(delta);
      if (dirtyIds === null) return null;
      if (dirtyIds.length === 0) {
        const sorted = [...prev.byId.values()].sort(compareThreadOrder);
        return { value: sorted.map(linkOutput), state: prev };
      }
      const fetched = fetchChangedThreads(ctx.db, delta, dirtyIds);
      const nextMap = new Map(prev.byId);
      for (const tid of dirtyIds) {
        const row = fetched.get(tid) ?? null;
        const wasIn = nextMap.has(tid);
        const matches = row !== null && (row.conversation_id === args.conversationId || row.origin_conversation_id === args.conversationId);
        if (wasIn && !matches) {
          if (prev.capped) return null;
          nextMap.delete(tid);
        } else if (matches) {
          if (wasIn && prev.capped && prev.floor && compareThreadOrder({ updatedAt: row.updated_at, threadId: row.thread_id }, prev.floor) > 0) {
            return null;
          }
          nextMap.set(tid, {
            threadId: row.thread_id,
            parentThreadId: row.parent_thread_id,
            updatedAt: row.updated_at,
          });
        }
      }
      const sorted = [...nextMap.values()].sort(compareThreadOrder).slice(0, limit);
      const byId = new Map(sorted.map((e) => [e.threadId, e]));
      const floor = sorted.length > 0 ? { updatedAt: sorted[sorted.length - 1]!.updatedAt, threadId: sorted[sorted.length - 1]!.threadId } : null;
      return {
        value: sorted.map(linkOutput),
        state: { byId, floor, capped: prev.capped || sorted.length >= limit },
      };
    },
  },
);

type IncrementalSummaryEntry = {
  threadId: string;
  updatedAt: number;
  summary: AgentThreadSummary;
};

type IncrementalSummariesState = {
  byId: Map<string, IncrementalSummaryEntry>;
  floor: { updatedAt: number; threadId: string } | null;
  capped: boolean;
};

const initSummaryWindow = (
  ctx: { db: OwnerDbReader; ownerId: string },
  conversationId: string,
  filter: string,
  windowSize: number,
): { sorted: IncrementalSummaryEntry[]; state: IncrementalSummariesState } => {
  const rows = conversationThreadRows(ctx.db, conversationId, filter, windowSize);
  const resolvedDevices = new Map<string, string>();
  const sorted: IncrementalSummaryEntry[] = rows.map((row) => ({
    threadId: row.thread_id,
    updatedAt: row.updated_at,
    summary: presentedSummary(ctx.db, row, ctx.ownerId, resolvedDevices),
  }));
  const byId = new Map(sorted.map((e) => [e.threadId, e]));
  const floor = sorted.length > 0 ? { updatedAt: sorted[sorted.length - 1]!.updatedAt, threadId: sorted[sorted.length - 1]!.threadId } : null;
  return {
    sorted,
    state: { byId, floor, capped: sorted.length >= windowSize },
  };
};

const applySummaryWindow = (
  ctx: { db: OwnerDbReader; ownerId: string },
  conversationId: string,
  liveOnly: boolean,
  windowSize: number,
  prev: IncrementalSummariesState,
  delta: FlushDelta,
): { sorted: IncrementalSummaryEntry[]; state: IncrementalSummariesState } | null => {
  const dirtyIds = dirtyThreadIdsFromDelta(delta);
  if (dirtyIds === null) return null;
  if (dirtyIds.length === 0) {
    const sorted = [...prev.byId.values()].sort(compareThreadOrder);
    return { sorted, state: prev };
  }
  const fetched = fetchChangedThreads(ctx.db, delta, dirtyIds);
  const resolvedDevices = sharedResolvedDevices(delta);
  const nextMap = new Map(prev.byId);
  for (const tid of dirtyIds) {
    const row = fetched.get(tid) ?? null;
    const wasIn = nextMap.has(tid);
    const matches =
      row !== null &&
      (row.conversation_id === conversationId || row.origin_conversation_id === conversationId) &&
      (!liveOnly || LIVE_STATUSES.has(row.status));
    if (wasIn && !matches) {
      if (prev.capped) return null;
      nextMap.delete(tid);
    } else if (matches) {
      if (wasIn && prev.capped && prev.floor && compareThreadOrder({ updatedAt: row.updated_at, threadId: row.thread_id }, prev.floor) > 0) {
        return null;
      }
      nextMap.set(tid, {
        threadId: row.thread_id,
        updatedAt: row.updated_at,
        summary: presentedSummary(ctx.db, row, ctx.ownerId, resolvedDevices),
      });
    }
  }
  const sorted = [...nextMap.values()].sort(compareThreadOrder).slice(0, windowSize);
  const byId = new Map(sorted.map((e) => [e.threadId, e]));
  const floor = sorted.length > 0 ? { updatedAt: sorted[sorted.length - 1]!.updatedAt, threadId: sorted[sorted.length - 1]!.threadId } : null;
  return {
    sorted,
    state: { byId, floor, capped: prev.capped || sorted.length >= windowSize },
  };
};

registerIncrementalView<{ conversationId: string; limit: number }, AgentThreadSummary[], IncrementalSummariesState>(
  "agentThreads.recent",
  {
    init(ctx, args) {
      const { sorted, state } = initSummaryWindow(ctx, args.conversationId, "", args.limit);
      return { value: sorted.map((e) => e.summary), state };
    },
    apply(ctx, args, prev, delta) {
      const next = applySummaryWindow(ctx, args.conversationId, false, args.limit, prev, delta);
      if (!next) return null;
      return { value: next.sorted.map((e) => e.summary), state: next.state };
    },
  },
);

registerIncrementalView<
  { conversationId: string; limit?: number },
  { threads: AgentThreadSummary[]; hasMore: boolean },
  IncrementalSummariesState
>("agentThreads.forConversation", {
  init(ctx, args) {
    const limit = args.limit ?? 30;
    const { sorted, state } = initSummaryWindow(ctx, args.conversationId, "", limit + 1);
    return {
      value: { threads: sorted.slice(0, limit).map((e) => e.summary), hasMore: sorted.length > limit },
      state,
    };
  },
  apply(ctx, args, prev, delta) {
    const limit = args.limit ?? 30;
    const next = applySummaryWindow(ctx, args.conversationId, false, limit + 1, prev, delta);
    if (!next) return null;
    return {
      value: { threads: next.sorted.slice(0, limit).map((e) => e.summary), hasMore: next.sorted.length > limit },
      state: next.state,
    };
  },
});

registerIncrementalView<{ conversationId: string }, AgentThreadSummary[], IncrementalSummariesState>(
  "agentThreads.running",
  {
    init(ctx, args) {
      const { sorted, state } = initSummaryWindow(
        ctx,
        args.conversationId,
        ` AND status IN ${LIVE_ROWS_SQL}`,
        RUNNING_AGENT_THREADS_LIMIT,
      );
      return { value: sorted.map((e) => e.summary), state };
    },
    apply(ctx, args, prev, delta) {
      const next = applySummaryWindow(ctx, args.conversationId, true, RUNNING_AGENT_THREADS_LIMIT, prev, delta);
      if (!next) return null;
      return { value: next.sorted.map((e) => e.summary), state: next.state };
    },
  },
);

registerIncrementalView<
  { conversationId: string; threadId: string },
  AgentThreadSummary | null,
  AgentThreadSummary | null
>("agentThreads.get", {
  init(ctx, args) {
    const row = readConversationThread(ctx.db, args.conversationId, args.threadId);
    const value =
      row && (row.conversation_id === args.conversationId || row.origin_conversation_id === args.conversationId)
        ? presentedSummary(ctx.db, row, ctx.ownerId)
        : null;
    return { value, state: value };
  },
  apply(ctx, args, prev, delta) {
    const dirtyIds = dirtyThreadIdsFromDelta(delta);
    if (dirtyIds === null) return null;
    if (isPlacementThreadId(args.threadId)) {
      const matching = dirtyIds.filter(
        (tid) => tid === prev?.threadId || placementRemoteThreadAgentId(tid) === args.threadId,
      );
      if (matching.length === 0) return { value: prev, state: prev };
      if (matching.length > 1) return null;
      const targetId = matching[0]!;
      const fetched = fetchChangedThreads(ctx.db, delta, [targetId]);
      const row = fetched.get(targetId) ?? null;
      if (
        row &&
        row.executor_device_id !== null &&
        placementRemoteThreadAgentId(row.thread_id) === args.threadId &&
        (row.conversation_id === args.conversationId || row.origin_conversation_id === args.conversationId)
      ) {
        const value = presentedSummary(ctx.db, row, ctx.ownerId, sharedResolvedDevices(delta));
        return { value, state: value };
      }
      return null;
    }
    if (!dirtyIds.includes(args.threadId)) return { value: prev, state: prev };
    const fetched = fetchChangedThreads(ctx.db, delta, [args.threadId]);
    const row = fetched.get(args.threadId) ?? null;
    const value =
      row && (row.conversation_id === args.conversationId || row.origin_conversation_id === args.conversationId)
        ? presentedSummary(ctx.db, row, ctx.ownerId, sharedResolvedDevices(delta))
        : null;
    return { value, state: value };
  },
});
