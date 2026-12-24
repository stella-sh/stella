import { helperWait, helperWaitsOnYouText, INPUT_ON_ITS_WAY_WAKER, peerCanWake, resultFinishedAgain } from "@stella/contracts/agent-messaging";
import { AGENT_MESSAGE_MAX_CHARS } from "@stella/contracts/agent-directory";
import {
  AGENT_REPORT_OFFER_MS,
  agentReportId,
  agentReportNoteId,
  agentReportReceipt,
  type AgentReportOutcome,
  type DeviceAgentReport,
  AGENT_REPORT_MAX_CHARS,
  AGENT_VIEW_EVENT,
  silentRunReport,
  withAgentViews,
} from "@stella/contracts/backend/agent-reports";
import { agentReportRecipient, agentStanding, recordedAgentFacts } from "@stella/contracts/agent-rules";
import { REFLECTION_DESCRIPTION, readReflectionNext } from "@stella/contracts/always-on";
import { resultWaitingFor, resultWakers, scheduleGoneText, teammatesGoneText, teammateWakerThreadId } from "@stella/contracts/agent-waiting";
import {
  AGENT_STOPPED_REASON,
  LIVE_STORED_AGENT_STATUSES,
  agentStatusSqlList,
  isAgentStopReason,
} from "@stella/contracts/agent-status";
import { runsAsPiAgent } from "../../cloud-agent-dispatch.js";
import { parseCloudExecutionSelection } from "../../turn-start-request.js";
import { type AgentChangeApplied, agentChangeHooks, appendAgentEvent } from "./agent-events.js";
import { deliverReportToAgent, reportCommandState, SUPERSEDED_REPORT } from "./agent-threads.js";
import { DEVICE_WAIT_JOB, deviceWaitScheduled, waitForDevice } from "../device-wait.js";
import { resolveCurrentDeviceId } from "./devices.js";
import { ackStarter, attemptCredit } from "./starter-debt.js";
import { object, optional, string } from "../args.js";
import { RpcError } from "../errors.js";
import { log } from "../../build-session/shared/keys.js";
import type {
  OwnerContext,
  OwnerDb,
  OwnerDbReader,
  OwnerDomain,
} from "../registry.js";

export const AGENT_REPORT_JOB = "agentReports.deliver";
export const TEAMMATE_WAITERS_JOB = "agentReports.wakeTeammateWaiters";
export const TEAMMATE_WAITS_INDEX_JOB = "agentReports.indexTeammateWaits";
export const AGENT_REPORT_AUDIT_JOB = "agentReports.audit";
const REPORT_AUDIT_FIRST_MS = 3 * 60_000;
const REPORT_AUDIT_MAX_MS = 60 * 60_000;
const REPORT_AUDIT_CHECKS_MAX = 12;

const LIVE_STATUSES = new Set<string>(LIVE_STORED_AGENT_STATUSES);
const WORKING_STATUSES_SQL = agentStatusSqlList(["running"]);
const REPORTABLE = new Set<string>(["completed", "failed", "canceled"]);
const REPORT_TEXT_MAX_CHARS = AGENT_REPORT_MAX_CHARS;

export const boundReportText = (text: string, threadId: string): string =>
  text.length <= REPORT_TEXT_MAX_CHARS
    ? text
    : `${text.slice(0, REPORT_TEXT_MAX_CHARS)}\n\n[Report shortened: ${text.length - REPORT_TEXT_MAX_CHARS} more characters are on thread_id ${threadId}.]`;
const TREE_DEPTH_MAX = 16;
const REPORT_DELIVERY_ATTEMPTS_MAX = 20;

type ThreadRow = {
  thread_id: string;
  conversation_id: string;
  owner_generation: string | null;
  idle_json?: string | null;
  parent_thread_id: string | null;
  origin_device_id: string | null;
  origin_conversation_id: string | null;
  description: string;
  agent_type: string;
  attempt_generation: number;
  status: string;
  result_json: string | null;
  error_message: string | null;
  origin_delivery_ack_at: number | null;
  updated_at: number;
  harness: string | null;
  executor_device_id: string | null;
  placement: string;
  execution_json: string | null;
};

type OutboxState = "pending" | "offered" | "delivered" | "dropped";

type OutboxRow = {
  report_id: string;
  kind: "report" | "note";
  thread_id: string;
  attempt_generation: number;
  conversation_id: string;
  owner_generation: string | null;
  requester_kind: "agent" | "conversation";
  requester_id: string;
  requester_generation: number | null;
  requester_was_live: number;
  outcome: AgentReportOutcome;
  description: string;
  agent_type: string;
  text: string;
  state: OutboxState;
  target_device_id: string | null;
  attempts: number;
  delivered_via: string | null;
  created_at: number;
  updated_at: number;
  delivered_at: number | null;
};

export const AGENT_REPORTS_MIGRATION = {
  id: "agent-reports.1-outbox",
  statements: [
    `CREATE TABLE agent_report_outbox (
       report_id TEXT PRIMARY KEY,
       kind TEXT NOT NULL,
       thread_id TEXT NOT NULL,
       attempt_generation INTEGER NOT NULL,
       conversation_id TEXT NOT NULL,
       owner_generation TEXT,
       requester_kind TEXT NOT NULL,
       requester_id TEXT NOT NULL,
       requester_generation INTEGER,
       requester_was_live INTEGER NOT NULL DEFAULT 0,
       outcome TEXT NOT NULL,
       description TEXT NOT NULL,
       agent_type TEXT NOT NULL,
       text TEXT NOT NULL,
       state TEXT NOT NULL,
       target_device_id TEXT,
       attempts INTEGER NOT NULL DEFAULT 0,
       delivered_via TEXT,
       created_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL,
       delivered_at INTEGER
     )`,
    "CREATE INDEX agent_report_outbox_requester ON agent_report_outbox (requester_id, requester_generation)",
    "CREATE INDEX agent_report_outbox_thread ON agent_report_outbox (thread_id, attempt_generation)",
    "CREATE INDEX agent_report_outbox_device ON agent_report_outbox (target_device_id, state) WHERE target_device_id IS NOT NULL",
    "CREATE INDEX IF NOT EXISTS agent_threads_parent ON agent_threads (parent_thread_id) WHERE parent_thread_id IS NOT NULL",
  ],
};

const readThread = (db: OwnerDbReader, threadId: string): ThreadRow | null =>
  db.one<ThreadRow>(
    "SELECT * FROM agent_threads WHERE thread_id = ?",
    threadId,
  );

const readOutbox = (db: OwnerDbReader, reportId: string): OutboxRow | null =>
  db.one<OutboxRow>(
    "SELECT * FROM agent_report_outbox WHERE report_id = ?",
    reportId,
  );

export const HELD_WHILE_STOPPED = "held_while_stopped";

export const liveDescendants = (db: OwnerDbReader, threadId: string): string[] =>
  db
    .all<{ thread_id: string }>(
      `WITH RECURSIVE tree(thread_id, depth) AS (
         SELECT thread_id, 1 FROM agent_threads WHERE parent_thread_id = ?
         UNION
         SELECT child.thread_id, tree.depth + 1 FROM agent_threads child
           JOIN tree ON child.parent_thread_id = tree.thread_id
          WHERE tree.depth < ${TREE_DEPTH_MAX}
       )
       SELECT DISTINCT t.thread_id FROM tree CROSS JOIN agent_threads t ON t.thread_id = tree.thread_id
        WHERE t.status IN ${WORKING_STATUSES_SQL}
           OR EXISTS (SELECT 1 FROM agent_commands c
                       WHERE c.thread_id = t.thread_id AND c.state IN ('pending', 'offered') AND c.kind IN ('message', 'resume')
                         AND COALESCE(c.outcome, '') <> '${HELD_WHILE_STOPPED}')
           OR EXISTS (SELECT 1 FROM agent_report_outbox o
                       WHERE o.requester_kind = 'agent' AND o.requester_id = t.thread_id
                         AND o.requester_generation = t.attempt_generation
                         AND o.requester_was_live = 0 AND o.state <> 'dropped')
        LIMIT 8`,
      threadId,
    )
    .map((row) => row.thread_id);

type Requester =
  | { kind: "agent"; threadId: string; thread: ThreadRow | null }
  | { kind: "conversation"; conversationId: string };

const conversationOf = (thread: ThreadRow): string =>
  thread.origin_conversation_id ?? thread.conversation_id;

const requesterOf = (db: OwnerDbReader, thread: ThreadRow): Requester => {
  const recipient = agentReportRecipient({
    threadId: thread.thread_id,
    parentThreadId: thread.parent_thread_id,
    conversationId: conversationOf(thread),
  });
  return recipient.kind === "agent"
    ? { kind: "agent", threadId: recipient.threadId, thread: readThread(db, recipient.threadId) }
    : recipient;
};

export const resultTextOf = (resultJson: string | null): string => {
  if (!resultJson) return "";
  try {
    const parsed = JSON.parse(resultJson) as { finalText?: unknown };
    if (parsed && typeof parsed === "object" && "finalText" in parsed) {
      return typeof parsed.finalText === "string" ? parsed.finalText.trim() : "";
    }
  } catch {
    return resultJson.trim();
  }
  return resultJson.trim();
};

/** Reflection's report carries its chosen next time for the owner store (always-on.ts); the chat never sees the tag. */
const withoutReflectionTag = (thread: ThreadRow, text: string): string =>
  text && thread.description === REFLECTION_DESCRIPTION ? readReflectionNext(text).text : text;

const reportText = (thread: ThreadRow, outcome: AgentReportOutcome): string => {
  if (outcome === "completed") {
    return boundReportText(withoutReflectionTag(thread, resultTextOf(thread.result_json)) || silentRunReport({}), thread.thread_id);
  }
  return boundReportText(
    thread.error_message?.trim() ||
      (outcome === "canceled" ? "The agent was stopped." : "The agent failed."),
    thread.thread_id,
  );
};

const deliveryJobId = (reportId: string): string => `agent-report:${reportId}`;

const scheduleDelivery = (
  db: OwnerDb,
  reportId: string,
  runAt: number,
): void => {
  db.run(
    `INSERT INTO owner_jobs (id, kind, run_at, payload, attempts) VALUES (?, ?, ?, ?, 0)
     ON CONFLICT (id) DO UPDATE SET kind = excluded.kind, run_at = excluded.run_at,
       payload = excluded.payload, attempts = 0`,
    deliveryJobId(reportId),
    AGENT_REPORT_JOB,
    Math.max(0, Math.floor(runAt)),
    JSON.stringify({ reportId }),
  );
};

const auditJobId = (threadId: string, attemptGeneration: number): string =>
  `agent-report-audit:${threadId}:${attemptGeneration}`;

/** Checks fall on whole minutes, so many reports that ended together are checked by one alarm. */
const auditAt = (at: number): number => Math.ceil(at / 60_000) * 60_000;

const scheduleAudit = (
  db: OwnerDb,
  thread: Pick<ThreadRow, "thread_id" | "attempt_generation">,
  runAt: number,
  checks: number,
  replace: boolean,
): void => {
  db.run(
    `INSERT INTO owner_jobs (id, kind, run_at, payload, attempts) VALUES (?, ?, ?, ?, 0)
     ON CONFLICT (id) DO ${replace ? "UPDATE SET run_at = excluded.run_at, payload = excluded.payload, attempts = 0" : "NOTHING"}`,
    auditJobId(thread.thread_id, thread.attempt_generation),
    AGENT_REPORT_AUDIT_JOB,
    Math.max(0, Math.floor(runAt)),
    JSON.stringify({
      threadId: thread.thread_id,
      attemptGeneration: thread.attempt_generation,
      checks,
    }),
  );
};

export const tellWaitingScheduleGone = (
  ctx: Pick<OwnerContext, "db" | "now">,
  args: { threadId: string; name: string; change: "removed" | "paused"; key: string },
): void => {
  const thread = readThread(ctx.db, args.threadId);
  if (!thread || !thread.owner_generation) return;
  const onCloudEngine =
    thread.status === "running" &&
    !thread.executor_device_id &&
    thread.placement !== "computer" &&
    (thread.harness !== null || runsOnCloudEngine(thread.execution_json));
  if (!endedWaiting(thread) && !onCloudEngine) return;
  queueAgentNote(ctx, {
    noteId: agentReportReceipt(`schedule-gone:${args.key}`),
    parentThreadId: thread.thread_id,
    conversationId: thread.conversation_id,
    ownerGeneration: thread.owner_generation,
    fromThreadId: thread.thread_id,
    text: scheduleGoneText(args.name, args.change),
  });
};

const runsOnCloudEngine = (executionJson: string | null): boolean => {
  if (!executionJson) return false;
  try {
    const parsed = parseCloudExecutionSelection(JSON.parse(executionJson));
    return parsed !== null && runsAsPiAgent(parsed);
  } catch {
    return false;
  }
};

export const endedWaiting = (thread: Pick<ThreadRow, "status" | "result_json">): boolean =>
  agentStanding(recordedAgentFacts({ status: thread.status, resultJson: thread.result_json })).state === "waiting";

export const deriveAgentReport = (
  db: OwnerDb,
  threadId: string,
  now: number,
): void => {
  const thread = readThread(db, threadId);
  if (!thread || !REPORTABLE.has(thread.status)) return;
  if (thread.origin_delivery_ack_at !== null) return;
  if (endedWaiting(thread)) return;
  if (thread.status === "completed" && resultFinishedAgain(thread.result_json)) return;
  if (thread.status === "canceled" && isAgentStopReason(thread.error_message)) {
    // The stop itself settled what was sent before it; the stopped attempt settles what it had read.
    ackStarter(db, thread.thread_id, attemptCredit(db, thread.thread_id, thread.attempt_generation));
    return;
  }
  const reportId = agentReportId(thread.thread_id, thread.attempt_generation);
  if (db.one("SELECT 1 AS found FROM agent_events WHERE event_key = ?", reportId) ||
      (db.one("SELECT 1 FROM event_archive") && db.one("SELECT 1 FROM agent_report_outbox WHERE report_id = ?", reportId))) return;
  scheduleAudit(db, thread, auditAt(now + REPORT_AUDIT_FIRST_MS), 0, false);
  const outcome = thread.status as AgentReportOutcome;
  fileReport(db, thread, reportId, outcome, reportText(thread, outcome), now);
};

export const fileEarlierAttemptReport = (
  db: OwnerDb,
  threadId: string,
  attemptGeneration: number,
  text: string,
  now: number,
): void => {
  const thread = readThread(db, threadId);
  if (!thread || attemptGeneration >= thread.attempt_generation || !text.trim()) return;
  const reportId = agentReportId(thread.thread_id, attemptGeneration);
  if (db.one("SELECT 1 AS found FROM agent_events WHERE event_key = ?", reportId) ||
      (db.one("SELECT 1 FROM event_archive") && db.one("SELECT 1 FROM agent_report_outbox WHERE report_id = ?", reportId))) return;
  fileReport(db, { ...thread, attempt_generation: attemptGeneration, status: "completed" }, reportId, "completed", boundReportText(text.trim(), thread.thread_id), now);
};

export const fileLateOutcome = (ctx: Pick<OwnerContext, "db" | "now">, threadId: string): void => {
  const thread = readThread(ctx.db, threadId);
  if (!thread?.owner_generation) return;
  const heading = `${thread.description.trim() || thread.thread_id} (thread ${thread.thread_id})`;
  const waiting = endedWaiting(thread);
  const waitingFor = waiting ? resultWaitingFor(thread.result_json) : undefined;
  let text: string;
  if (waiting) {
    text = `[Agent not canceled] ${heading}\n\nIt was still at work on its computer and is now waiting${waitingFor ? ` for ${waitingFor}` : ""}.`;
  } else if (thread.status === "completed" || thread.status === "failed") {
    text = `${reportHeading(thread.status)} ${heading}\n\n${reportText(thread, thread.status)}`;
  } else {
    return;
  }
  if (text.length > AGENT_MESSAGE_MAX_CHARS) {
    const shortened = `\n\n[Report shortened: the whole result is on thread_id ${thread.thread_id}.]`;
    text = `${text.slice(0, AGENT_MESSAGE_MAX_CHARS - shortened.length)}${shortened}`;
  }
  const noteId = agentReportNoteId("note:late", agentReportId(thread.thread_id, thread.attempt_generation));
  const requester = requesterOf(ctx.db, thread);
  if (requester.kind === "agent") {
    queueAgentNote(ctx, {
      noteId,
      parentThreadId: requester.threadId,
      conversationId: thread.conversation_id,
      ownerGeneration: thread.owner_generation,
      fromThreadId: thread.thread_id,
      text,
    });
  } else {
    queueStellaNote(ctx, {
      noteId,
      conversationId: requester.conversationId,
      ownerGeneration: thread.owner_generation,
      fromThreadId: thread.thread_id,
      text,
    });
  }
};

const VIEWS_TOLD_EVENT = "views_told";

const slugsOf = (rows: readonly { detail: string | null }[], key: "slug" | "slugs"): string[] => {
  const slugs = new Set<string>();
  for (const { detail } of rows) {
    try {
      const value = (JSON.parse(detail ?? "{}") as Record<string, unknown>)[key];
      for (const slug of Array.isArray(value) ? value : [value]) if (typeof slug === "string" && slug) slugs.add(slug);
    } catch {
      // An unreadable event names no View.
    }
  }
  return [...slugs];
};

const tellViews = (db: OwnerDb, threadId: string, conversationId: string, itemId: string, now: number): void => {
  // Preserve SQLite's single-index seek for MAX(seq) on unsealed accounts.
  const events = db.one("SELECT 1 FROM event_archive WHERE id=1") ? "agent_workflow_events" : "agent_events";
  const told = db.one<{ seq: number | null }>(
    `SELECT MAX(seq) AS seq FROM ${events} WHERE thread_id = ? AND kind = ?`,
    threadId,
    VIEWS_TOLD_EVENT,
  )?.seq ?? 0;
  const slugs = slugsOf(
    db.all<{ detail: string | null }>(
      `SELECT detail FROM ${events} WHERE thread_id = ? AND kind = ? AND seq > ? ORDER BY seq`,
      threadId,
      AGENT_VIEW_EVENT,
      told,
    ),
    "slug",
  );
  if (slugs.length === 0) return;
  appendAgentEvent(db, {
    key: `${VIEWS_TOLD_EVENT}:${itemId}`,
    kind: VIEWS_TOLD_EVENT,
    source: "owner:report-outbox",
    threadId,
    conversationId,
    detail: { reportId: itemId, slugs },
    createdAt: now,
  });
};

const viewsOf = (db: OwnerDbReader, row: OutboxRow): string[] =>
  row.requester_kind !== "conversation"
    ? []
    : slugsOf(db.all<{ detail: string | null }>("SELECT detail FROM agent_workflow_events WHERE event_key = ?", `${VIEWS_TOLD_EVENT}:${row.report_id}`), "slugs");

const fileReport = (
  db: OwnerDb,
  thread: ThreadRow,
  reportId: string,
  outcome: AgentReportOutcome,
  text: string,
  now: number,
): void => {
  const requester = requesterOf(db, thread);
  // The report answers what the reported attempt had read (its frozen cut), whenever it is filed: the current
  // attempt's or an earlier one's filed late alike, so nothing that reached the thread after it is credited.
  ackStarter(db, thread.thread_id, attemptCredit(db, thread.thread_id, thread.attempt_generation));
  appendAgentEvent(db, {
    key: reportId,
    kind: "report",
    source: "ledger",
    threadId: thread.thread_id,
    conversationId: thread.conversation_id,
    attemptGeneration: thread.attempt_generation,
    status: thread.status,
    outcome,
    detail: {
      reportId,
      requester:
        requester.kind === "agent"
          ? { kind: "agent", threadId: requester.threadId }
          : { kind: "conversation", conversationId: requester.conversationId },
    },
    createdAt: now,
  });
  db.run(
    `INSERT INTO agent_report_outbox
       (report_id, kind, thread_id, attempt_generation, conversation_id, owner_generation, requester_kind,
        requester_id, requester_generation, requester_was_live, outcome, description, agent_type, text,
        state, attempts, created_at, updated_at)
     VALUES (?, 'report', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)
     ON CONFLICT (report_id) DO NOTHING`,
    reportId,
    thread.thread_id,
    thread.attempt_generation,
    thread.conversation_id,
    thread.owner_generation,
    requester.kind,
    requester.kind === "agent" ? requester.threadId : requester.conversationId,
    requester.kind === "agent"
      ? (requester.thread?.attempt_generation ?? null)
      : null,
    requester.kind === "agent" &&
      requester.thread &&
      LIVE_STATUSES.has(requester.thread.status)
      ? 1
      : 0,
    outcome,
    thread.description,
    thread.agent_type,
    text,
    now,
    now,
  );
  if (requester.kind === "conversation" && outcome === "completed") tellViews(db, thread.thread_id, thread.conversation_id, reportId, now);
  scheduleDelivery(db, reportId, now);
};

agentChangeHooks.push(deriveAgentReport);

const runtimeOf = (db: OwnerDbReader, row: ThreadRow): string | null => {
  const device = row.executor_device_id ?? (row.placement === "computer" ? row.origin_device_id : null);
  if (device) return `device:${resolveCurrentDeviceId(db, device)}`;
  return row.harness === "pi" ? "cloud-pi" : null;
};

const sameRuntime = (db: OwnerDbReader, lead: ThreadRow, helper: ThreadRow): boolean => {
  if (helper.executor_device_id !== null) return false;
  if (helper.placement !== "computer" && helper.harness !== "pi") return false;
  const runtime = runtimeOf(db, helper);
  return runtime !== null && runtime === runtimeOf(db, lead);
};

type RecordedWait = { waitingFor?: string; wakers?: string[]; key: string };

export const waitOf = (row: ThreadRow): RecordedWait | undefined => {
  if (endedWaiting(row)) {
    const waitingFor = resultWaitingFor(row.result_json);
    const wakers = resultWakers(row.result_json);
    return { ...(waitingFor !== undefined ? { waitingFor } : {}), ...(wakers ? { wakers } : {}), key: String(row.attempt_generation) };
  }
  if (row.status !== "running" || !row.idle_json) return undefined;
  try {
    const idle = JSON.parse(row.idle_json) as { idle?: unknown; attempt?: unknown; at?: unknown; waitingFor?: unknown; wakers?: unknown };
    if (idle.idle !== true || idle.attempt !== row.attempt_generation || typeof idle.at !== "number") return undefined;
    const wakers = Array.isArray(idle.wakers) ? idle.wakers.filter((waker): waker is string => typeof waker === "string") : undefined;
    return {
      ...(typeof idle.waitingFor === "string" ? { waitingFor: idle.waitingFor } : {}),
      ...(wakers ? { wakers } : {}),
      key: `${row.attempt_generation}:${idle.at}`,
    };
  } catch {
    return undefined;
  }
};

export const waitOnStarter = (row: ThreadRow): RecordedWait | undefined => {
  const wait = waitOf(row);
  return wait && helperWait(wait).onStarter ? wait : undefined;
};

const leadIdle = (db: OwnerDbReader, lead: ThreadRow): boolean => {
  const wait = waitOf(lead);
  if (!wait || !lead.owner_generation) return false;
  if (wait.wakers ? wait.wakers.includes(INPUT_ON_ITS_WAY_WAKER) : (wait.waitingFor ?? "").includes(INPUT_ON_ITS_WAY_WAKER)) {
    return false;
  }
  return !db.one(
    `SELECT 1 AS found WHERE EXISTS (SELECT 1 FROM agent_commands WHERE thread_id = ? AND state IN ('pending', 'offered') AND kind IN ('message', 'resume')
                                      AND COALESCE(outcome, '') <> '${HELD_WHILE_STOPPED}')
        OR EXISTS (SELECT 1 FROM agent_report_outbox WHERE requester_kind = 'agent' AND requester_id = ? AND state IN ('pending', 'offered'))`,
    lead.thread_id,
    lead.thread_id,
  );
};

const remindLead = (db: OwnerDb, lead: ThreadRow, helper: ThreadRow, wait: RecordedWait, now: number): void => {
  const noteId = agentReportReceipt(`helper-waits-on-you:${helper.thread_id}:${wait.key}`);
  if (readOutbox(db, noteId)) return;
  queueAgentNote(
    { db, now },
    {
      noteId,
      parentThreadId: lead.thread_id,
      conversationId: lead.conversation_id,
      ownerGeneration: lead.owner_generation!,
      fromThreadId: helper.thread_id,
      text: helperWaitsOnYouText([{ threadId: helper.thread_id, description: helper.description || helper.thread_id }]),
    },
  );
};

const remindLeadsOfWaitingHelpers = (db: OwnerDb, threadId: string, now: number): void => {
  const thread = readThread(db, threadId);
  if (!thread || !waitOf(thread)) return;
  const pairs: Array<[ThreadRow, ThreadRow, RecordedWait]> = [];
  const own = thread.parent_thread_id && thread.parent_thread_id !== thread.thread_id ? waitOnStarter(thread) : undefined;
  if (own) {
    const lead = readThread(db, thread.parent_thread_id!);
    if (lead) pairs.push([lead, thread, own]);
  }
  for (const helper of db.all<ThreadRow>(
    "SELECT * FROM agent_threads WHERE parent_thread_id = ? AND thread_id <> ? AND status IN ('completed', 'running') LIMIT 50",
    thread.thread_id,
    thread.thread_id,
  )) {
    const wait = waitOnStarter(helper);
    if (wait) pairs.push([thread, helper, wait]);
  }
  for (const [lead, helper, wait] of pairs) {
    if (sameRuntime(db, lead, helper) || !leadIdle(db, lead)) continue;
    remindLead(db, lead, helper, wait, now);
  }
};

agentChangeHooks.push(remindLeadsOfWaitingHelpers);

export const peerCanWakeRow = (row: ThreadRow): boolean => {
  const waiting = waitOf(row);
  return peerCanWake({ live: waiting !== undefined || LIVE_STATUSES.has(row.status), waiting });
};

const teammateWait = (row: ThreadRow): { key: string; teammates: string[] } | undefined => {
  const wait = waitOf(row);
  if (!wait?.wakers?.length) return undefined;
  const teammates = wait.wakers.map(teammateWakerThreadId);
  if (teammates.some((id) => id === undefined)) return undefined;
  return { key: wait.key, teammates: [...new Set(teammates as string[])] };
};

const TEAMMATE_WAITERS_PAGE = 50;
const TEAMMATE_WAITS_INDEX_PAGE = 200;

const indexTeammateWait = (db: OwnerDb, threadId: string, thread: ThreadRow | null): void => {
  db.run("DELETE FROM agent_teammate_waits WHERE waiter_thread_id = ?", threadId);
  const wait = thread ? teammateWait(thread) : undefined;
  if (!wait) return;
  for (const teammate of wait.teammates) {
    db.run(
      "INSERT OR IGNORE INTO agent_teammate_waits (teammate_thread_id, waiter_thread_id, wait_key) VALUES (?, ?, ?)",
      teammate,
      threadId,
      wait.key,
    );
  }
};

const scheduleOnce = (db: OwnerDb, id: string, kind: string, payload: unknown, runAt: number): void => {
  db.run(
    `INSERT INTO owner_jobs (id, kind, run_at, payload, attempts) VALUES (?, ?, ?, ?, 0)
     ON CONFLICT (id) DO UPDATE SET kind = excluded.kind, run_at = excluded.run_at,
       payload = excluded.payload, attempts = 0`,
    id,
    kind,
    Math.max(0, Math.floor(runAt)),
    JSON.stringify(payload),
  );
};

const wakeTeammateWaiters = (db: OwnerDb, teammateThreadId: string, after: string, now: number): void => {
  const page = db.all<{ waiter_thread_id: string }>(
    `SELECT waiter_thread_id FROM agent_teammate_waits
      WHERE teammate_thread_id = ? AND waiter_thread_id > ?
      ORDER BY waiter_thread_id LIMIT ?`,
    teammateThreadId,
    after,
    TEAMMATE_WAITERS_PAGE,
  );
  for (const { waiter_thread_id } of page) {
    const waiter = readThread(db, waiter_thread_id);
    if (waiter) wakeIfNoTeammateCanWake(db, waiter, now);
    else db.run("DELETE FROM agent_teammate_waits WHERE waiter_thread_id = ?", waiter_thread_id);
  }
  if (page.length === TEAMMATE_WAITERS_PAGE) {
    scheduleOnce(
      db,
      `teammate-waiters:${teammateThreadId}`,
      TEAMMATE_WAITERS_JOB,
      { teammateThreadId, after: page[page.length - 1]!.waiter_thread_id },
      now,
    );
  }
};

const runTeammateWaiters = (ctx: OwnerContext, payload: unknown): void => {
  const { teammateThreadId, after } = (payload ?? {}) as { teammateThreadId?: unknown; after?: unknown };
  if (typeof teammateThreadId !== "string" || !teammateThreadId || typeof after !== "string") return;
  wakeTeammateWaiters(ctx.db, teammateThreadId, after, ctx.now);
};

const runTeammateWaitsIndex = (ctx: OwnerContext, payload: unknown): void => {
  const after = typeof (payload as { after?: unknown } | null)?.after === "string" ? (payload as { after: string }).after : "";
  const rows = ctx.db.all<ThreadRow>(
    "SELECT * FROM agent_threads WHERE thread_id > ? ORDER BY thread_id LIMIT ?",
    after,
    TEAMMATE_WAITS_INDEX_PAGE,
  );
  for (const row of rows) {
    indexTeammateWait(ctx.db, row.thread_id, row);
    wakeIfNoTeammateCanWake(ctx.db, row, ctx.now);
  }
  if (rows.length === TEAMMATE_WAITS_INDEX_PAGE) {
    scheduleOnce(ctx.db, TEAMMATE_WAITS_INDEX_JOB_ID, TEAMMATE_WAITS_INDEX_JOB, { after: rows[rows.length - 1]!.thread_id }, ctx.now);
  }
};

const TEAMMATE_WAITS_INDEX_JOB_ID = "agent-teammate-waits:index";

export const AGENT_REPORTS_TEAMMATE_WAITS_MIGRATION = {
  id: "agent-reports.4-teammate-waits",
  statements: [
    `CREATE TABLE agent_teammate_waits (
       teammate_thread_id TEXT NOT NULL,
       waiter_thread_id TEXT NOT NULL,
       wait_key TEXT NOT NULL,
       PRIMARY KEY (teammate_thread_id, waiter_thread_id)
     )`,
    "CREATE INDEX agent_teammate_waits_waiter ON agent_teammate_waits (waiter_thread_id)",
    `INSERT INTO owner_jobs (id, kind, run_at, payload, attempts)
       VALUES ('${TEAMMATE_WAITS_INDEX_JOB_ID}', '${TEAMMATE_WAITS_INDEX_JOB}', 0, json_object('after', ''), 0)
       ON CONFLICT (id) DO NOTHING`,
  ],
};

const wakeIfNoTeammateCanWake = (db: OwnerDb, waiter: ThreadRow, now: number): void => {
  const wait = teammateWait(waiter);
  if (!wait || !leadIdle(db, waiter)) return;
  const teammates = wait.teammates.map((id) => ({ id, row: readThread(db, id) }));
  if (teammates.some(({ row }) => row !== null && peerCanWakeRow(row))) return;
  const noteId = agentReportReceipt(`teammates-gone:${waiter.thread_id}:${wait.key}`);
  if (readOutbox(db, noteId)) return;
  queueAgentNote(
    { db, now },
    {
      noteId,
      parentThreadId: waiter.thread_id,
      conversationId: waiter.conversation_id,
      ownerGeneration: waiter.owner_generation!,
      fromThreadId: teammates[0]!.id,
      text: teammatesGoneText(teammates.map(({ id, row }) => ({ threadId: id, description: row?.description || id }))),
    },
  );
};

const wakeTasksPastTheirTeammates = (db: OwnerDb, threadId: string, now: number, applied: AgentChangeApplied): void => {
  const thread = readThread(db, threadId);
  indexTeammateWait(db, threadId, thread);
  if (!thread) return;
  wakeIfNoTeammateCanWake(db, thread, now);
  const before = applied.threadBefore as ThreadRow | null;
  if (!before || !peerCanWakeRow(before) || peerCanWakeRow(thread)) return;
  wakeTeammateWaiters(db, threadId, "", now);
};

agentChangeHooks.push(wakeTasksPastTheirTeammates);

const settle = (
  ctx: OwnerContext,
  row: OutboxRow,
  state: "delivered" | "dropped",
  via: string,
  detail?: Record<string, unknown>,
  reasonCode?: "conversation_gone" | "requester_not_delivered" | "delivery_attempts_exhausted" | "superseded",
): void => {
  log("info", "agent_report_settled", {
    state,
    via,
    ...(state === "dropped" ? { reason: reasonCode ?? "unknown" } : {}),
    ageMs: ctx.now - row.created_at,
  });
  ctx.db.run(
    `UPDATE agent_report_outbox SET state = ?, delivered_via = ?, updated_at = ?,
       delivered_at = CASE WHEN ? = 'delivered' THEN ? ELSE delivered_at END
     WHERE report_id = ? AND state IN ('pending', 'offered')`,
    state,
    via,
    ctx.now,
    state,
    ctx.now,
    row.report_id,
  );
  appendAgentEvent(ctx.db, {
    key: `report_${state}:${row.report_id}`,
    kind: state === "delivered" ? "report_delivered" : "report_dropped",
    source: via,
    threadId: row.kind === "report" ? row.thread_id : null,
    conversationId: row.conversation_id,
    attemptGeneration: row.kind === "report" ? row.attempt_generation : null,
    ...(row.kind === "report" ? { outcome: row.outcome } : {}),
    detail: {
      reportId: row.report_id,
      kind: row.kind,
      requester: row.requester_id,
      ...detail,
    },
    createdAt: ctx.now,
  });
  ctx.jobs.cancel(deliveryJobId(row.report_id));
  if (state === "delivered" && row.kind === "report") {
    ctx.db.run(
      `UPDATE agent_threads SET origin_delivery_ack_at = ?
        WHERE thread_id = ? AND attempt_generation = ? AND origin_delivery_ack_at IS NULL`,
      ctx.now,
      row.thread_id,
      row.attempt_generation,
    );
  }
  if (state === "dropped" && row.kind === "report" && reasonCode !== "superseded") {
    scheduleAudit(ctx.db, { thread_id: row.thread_id, attempt_generation: row.attempt_generation }, ctx.now, REPORT_AUDIT_CHECKS_MAX - 1, true);
  }
};

const conversationExists = (
  db: OwnerDbReader,
  conversationId: string,
): boolean =>
  Boolean(
    db.one(
      "SELECT 1 AS found FROM conversations WHERE conversation_id = ? AND deleted_at IS NULL",
      conversationId,
    ),
  );

const reportHeading = (outcome: AgentReportOutcome): string =>
  outcome === "completed"
    ? "[Agent completed]"
    : outcome === "canceled"
      ? "[Agent canceled]"
      : "[Agent failed]";

const offerToDevice = (
  ctx: OwnerContext,
  row: OutboxRow,
  deviceId: string,
  epoch: number | null,
): void => {
  const current = readOutbox(ctx.db, row.report_id);
  if (!current || current.attempts !== row.attempts || (current.state !== "pending" && current.state !== "offered")) return;
  const online = ctx.host.isDeviceOnline(deviceId);
  // Offered already and not answered: it keeps waiting there, and trying again is not a change to record.
  const again = current.state === "offered" && current.target_device_id === deviceId;
  if (!online) waitForDevice(ctx, deviceId);
  if (again && !online) return;
  ctx.db.run(
    `UPDATE agent_report_outbox SET state = 'offered', target_device_id = ?,
       attempts = attempts + 1, updated_at = ? WHERE report_id = ?`,
    deviceId,
    ctx.now,
    row.report_id,
  );
  if (!again) appendAgentEvent(ctx.db, {
    key: `report_offered:${row.report_id}:${row.attempts + 1}`,
    kind: "report_offered",
    source: "owner:report-outbox",
    threadId: row.kind === "report" ? row.thread_id : null,
    conversationId: row.conversation_id,
    attemptGeneration: row.kind === "report" ? row.attempt_generation : null,
    detail: {
      reportId: row.report_id,
      kind: row.kind,
      deviceId,
      ...(epoch !== null ? { brainEpoch: epoch } : {}),
    },
    createdAt: ctx.now,
  });
  if (!online) return;
  ctx.jobs.schedule(
    AGENT_REPORT_JOB,
    ctx.now + AGENT_REPORT_OFFER_MS,
    { reportId: row.report_id },
    { id: deliveryJobId(row.report_id) },
  );
};

type WaitingReport = { report_id: string; requester_id: string; created_at: number };

const oldestFirst = (a: WaitingReport, b: WaitingReport): number =>
  a.created_at - b.created_at || (a.report_id < b.report_id ? -1 : 1);

const waitingOn = (db: OwnerDbReader, deviceId: string): WaitingReport[] =>
  db.all<WaitingReport>(
    `SELECT report_id, requester_id, created_at FROM agent_report_outbox o
      WHERE target_device_id = ? AND state = 'offered' AND requester_kind = 'conversation'
        AND NOT EXISTS (SELECT 1 FROM owner_jobs j WHERE j.id = 'agent-report:' || o.report_id)
      ORDER BY created_at ASC, report_id ASC`,
    deviceId,
  );

/** Chat reports that wait on a computer's shared wait instead of a retry of their own, oldest first. */
const waitingReports = (db: OwnerDbReader, where: { deviceId: string } | { conversationId: string }): WaitingReport[] => {
  if ("deviceId" in where) return waitingOn(db, where.deviceId);
  // A chat's own index entries lead to every report it ever got, and reading one means reading past its text. In a long
  // chat that held the whole account up for over a second on each new report, so go by the computers reports wait for.
  const waiting: WaitingReport[] = [];
  for (let after = ""; ; ) {
    const target = db.one<{ id: string | null }>(
      "SELECT MIN(target_device_id) AS id FROM agent_report_outbox WHERE target_device_id > ?",
      after,
    )?.id;
    if (!target) break;
    waiting.push(...waitingOn(db, target).filter((report) => report.requester_id === where.conversationId));
    after = target;
  }
  return waiting.sort(oldestFirst);
};

const deliverInOrder = (ctx: Pick<OwnerContext, "jobs" | "now">, reports: readonly { report_id: string }[], from: number): void =>
  reports.forEach(({ report_id }, index) =>
    ctx.jobs.schedule(AGENT_REPORT_JOB, from + index, { reportId: report_id }, { id: deliveryJobId(report_id) }),
  );

/** Reports still waiting under an id this computer had before: all are offered again, to its current one. */
const reofferReplaced = (ctx: OwnerContext, deviceId: string): WaitingReport[] => {
  const replaced = ctx.db
    .all<{ id: string }>(
      `WITH RECURSIVE replaced(id) AS (
         SELECT previous_device_id FROM device_successors WHERE device_id = ?
         UNION SELECT s.previous_device_id FROM device_successors s JOIN replaced r ON s.device_id = r.id
       ) SELECT id FROM replaced`,
      deviceId,
    )
    .flatMap(({ id }) => waitingReports(ctx.db, { deviceId: id }))
    .sort(oldestFirst);
  deliverInOrder(ctx, replaced, ctx.now);
  return replaced;
};

/** While the computer is away its chats may have moved, so each chat's oldest waiting report asks where it goes now. */
export const checkWaitingReports = (ctx: OwnerContext, deviceId: string): { waiting: number; newest: number } => {
  const replaced = reofferReplaced(ctx, deviceId);
  const waiting = waitingReports(ctx.db, { deviceId });
  const oldest = new Map<string, WaitingReport>();
  for (const report of waiting) if (!oldest.has(report.requester_id)) oldest.set(report.requester_id, report);
  deliverInOrder(ctx, [...oldest.values()], ctx.now);
  return { waiting: waiting.length + replaced.length, newest: Math.max(waiting.at(-1)?.created_at ?? 0, replaced.at(-1)?.created_at ?? 0) };
};

/** The computer is back and reads its waiting reports itself; unanswered ones are offered again as usual. */
export const resumeWaitingReports = (ctx: OwnerContext, deviceId: string): void => {
  reofferReplaced(ctx, deviceId);
  deliverInOrder(ctx, waitingReports(ctx.db, { deviceId }), ctx.now + AGENT_REPORT_OFFER_MS);
};

/** A chat that starts a turn may have moved off the computer its reports wait for. */
export const checkConversationReports = (ctx: Pick<OwnerContext, "db" | "jobs" | "now">, conversationId: string): void => {
  if (!ctx.db.one("SELECT 1 AS found FROM owner_jobs WHERE kind = ? LIMIT 1", DEVICE_WAIT_JOB)) return;
  deliverInOrder(ctx, waitingReports(ctx.db, { conversationId }).slice(0, 1), ctx.now);
};

const brainDevice = async (
  ctx: OwnerContext,
  row: OutboxRow,
  sender: string | null,
): Promise<{ deviceId: string; epoch: number | null } | null> => {
  const target = await ctx.host.agentReportTarget({
    conversationId: row.requester_id,
    ownerGeneration: row.owner_generation ?? "",
  });
  if (target.kind === "device") {
    return {
      deviceId: resolveCurrentDeviceId(ctx.db, target.deviceId),
      epoch: target.epoch,
    };
  }
  if (target.kind === "sender" && sender) {
    return { deviceId: resolveCurrentDeviceId(ctx.db, sender), epoch: null };
  }
  return null;
};

// An unadmitted message (including a background exit) resumes a failed thread.
// Let it settle first: a dropped command still needs the real failure report,
// but once a new attempt starts only that attempt can announce a failure.
const failureDisposition = (db: OwnerDbReader, row: OutboxRow): "send" | "wait" | "superseded" => {
  if (row.kind !== "report" || row.outcome !== "failed") return "send";
  const current = db.one<Pick<ThreadRow, "attempt_generation" | "status">>(
    "SELECT attempt_generation, status FROM agent_threads WHERE thread_id = ?",
    row.thread_id,
  );
  if (current && (current.attempt_generation !== row.attempt_generation || current.status !== "failed")) return "superseded";
  return db.one(
    `SELECT 1 AS found FROM agent_commands WHERE thread_id = ? AND state IN ('pending', 'offered')
       AND kind IN ('message', 'resume') AND COALESCE(outcome, '') <> ? LIMIT 1`,
    row.thread_id,
    HELD_WHILE_STOPPED,
  ) ? "wait" : "send";
};

const holdFailure = (ctx: OwnerContext, row: OutboxRow): boolean => {
  switch (failureDisposition(ctx.db, row)) {
    case "send": return false;
    case "wait":
      ctx.jobs.schedule(AGENT_REPORT_JOB, ctx.now + 30_000, { reportId: row.report_id }, { id: deliveryJobId(row.report_id) });
      return true;
    case "superseded":
      settle(ctx, row, "dropped", "owner:report-outbox", { reason: "superseded" }, "superseded");
      return true;
  }
};

const deliverToConversation = async (
  ctx: OwnerContext,
  row: OutboxRow,
  thread: ThreadRow | null,
): Promise<void> => {
  if (!conversationExists(ctx.db, row.requester_id)) {
    settle(ctx, row, "dropped", "owner:report-outbox", {
      reason: "conversation_gone",
    }, "conversation_gone");
    return;
  }
  const sender =
    row.kind === "report"
      ? (thread?.origin_device_id ?? null)
      : (readThread(ctx.db, row.thread_id)?.origin_device_id ?? null);
  const device = await brainDevice(ctx, row, sender);
  if (holdFailure(ctx, row)) return;
  // Once this chat can be reached, what waited for it goes in order: older reports before this one, newer ones after.
  const reachable = !device || ctx.host.isDeviceOnline(device.deviceId);
  const others = reachable ? waitingReports(ctx.db, { conversationId: row.requester_id }).filter((report) => report.report_id !== row.report_id) : [];
  const older = others.filter((report) => report.created_at < row.created_at || (report.created_at === row.created_at && report.report_id < row.report_id));
  if (older.length > 0) {
    deliverInOrder(ctx, [...older, row], ctx.now);
    return;
  }
  if (device) {
    offerToDevice(ctx, row, device.deviceId, device.epoch);
    deliverInOrder(ctx, others, ctx.now);
    return;
  }
  const ownerGeneration =
    row.owner_generation ?? thread?.owner_generation ?? "";
  if (row.kind === "note") {
    await ctx.host.startAgentMessageTurn({
      ownerGeneration,
      conversationId: row.requester_id,
      clientMsgId: row.report_id,
      prompt: withAgentViews(row.text, viewsOf(ctx.db, row)),
    });
  } else {
    await ctx.host.deliverAgentCompletion({
      ownerGeneration,
      conversationId: row.requester_id,
      threadId: row.thread_id,
      attemptGeneration: row.attempt_generation,
      description: row.description,
      status: row.outcome,
      ...(row.outcome === "completed"
        ? { resultJson: JSON.stringify({ finalText: row.text }) }
        : { errorMessage: row.text }),
      views: viewsOf(ctx.db, row),
      threadUpdatedAt: thread?.updated_at ?? row.created_at,
      clientMsgId: agentReportReceipt(row.report_id),
    });
  }
  settle(ctx, row, "delivered", "cloud");
  deliverInOrder(ctx, others, ctx.now);
};

export const reportCommandSettled = (
  ctx: OwnerContext,
  reportId: string,
  command: { state: string; outcome: string | null },
): void => {
  const row = readOutbox(ctx.db, reportId);
  if (!row || row.requester_kind !== "agent" || (row.state !== "pending" && row.state !== "offered")) return;
  switch (command.state) {
    case "delivered":
      settle(ctx, row, "delivered", `agent:${row.requester_id}`);
      return;
    case "dropped":
    case "superseded":
      if (command.outcome === SUPERSEDED_REPORT) {
        settle(ctx, row, "dropped", "owner:command-outbox", { reason: "superseded" }, "superseded");
        return;
      }
      settle(ctx, row, "dropped", "owner:command-outbox", { reason: `not delivered to ${row.requester_id}: ${command.outcome ?? command.state}` }, "requester_not_delivered");
      return;
    case "pending":
    case "offered":
      if (row.state === "pending") {
        ctx.db.run(
          "UPDATE agent_report_outbox SET state = 'offered', target_device_id = NULL, attempts = attempts + 1, updated_at = ? WHERE report_id = ? AND state = 'pending'",
          ctx.now,
          row.report_id,
        );
        appendAgentEvent(ctx.db, {
          key: `report_offered:${row.report_id}:agent`,
          kind: "report_offered",
          source: "owner:command-outbox",
          threadId: row.kind === "report" ? row.thread_id : null,
          conversationId: row.conversation_id,
          attemptGeneration: row.kind === "report" ? row.attempt_generation : null,
          detail: { reportId: row.report_id, kind: row.kind, requester: row.requester_id, command: command.state },
          createdAt: ctx.now,
        });
      }
      ctx.jobs.cancel(deliveryJobId(row.report_id));
      return;
    default:
      return;
  }
};

const route = async (ctx: OwnerContext, row: OutboxRow): Promise<void> => {
  const thread =
    row.kind === "report" ? readThread(ctx.db, row.thread_id) : null;
  if (row.requester_kind === "agent") {
    if (holdFailure(ctx, row)) return;
    const parent = readThread(ctx.db, row.requester_id);
    if (!parent) {
      throw new Error(
        `${row.requester_id}, which started ${row.thread_id}, is not recorded yet.`,
      );
    }
    await deliverReportToAgent(ctx, {
      reportId: row.report_id,
      parentThreadId: parent.thread_id,
      ownerGeneration: row.owner_generation ?? parent.owner_generation ?? "",
      text:
        row.kind === "note"
          ? row.text
          : `${reportHeading(row.outcome)} ${row.description.trim() || row.thread_id} (thread ${row.thread_id})\n\n${row.text}`,
      fromThreadId: row.thread_id,
    });
    const command = reportCommandState(ctx.db, row.report_id);
    if (!command) throw new Error(`The message carrying ${row.report_id} to ${parent.thread_id} was not recorded.`);
    reportCommandSettled(ctx, row.report_id, command);
    return;
  }
  await deliverToConversation(ctx, row, thread);
};

const deliver = async (ctx: OwnerContext, payload: unknown): Promise<void> => {
  const reportId = (payload as { reportId?: unknown } | null)?.reportId;
  if (typeof reportId !== "string") return;
  const row = readOutbox(ctx.db, reportId);
  if (!row || (row.state !== "pending" && row.state !== "offered")) return;
  try {
    await route(ctx, row);
  } catch (error) {
    const failures =
      (ctx.db.one<{ failures: number }>(
        "SELECT COUNT(*) AS failures FROM agent_workflow_events WHERE event_key > ? AND event_key < ?",
        `report_failed:${row.report_id}:`,
        `report_failed:${row.report_id};`,
      )?.failures ?? 0) + 1;
    const reason =
      error instanceof Error
        ? error.message.slice(0, 300)
        : String(error).slice(0, 300);
    appendAgentEvent(ctx.db, {
      key: `report_failed:${row.report_id}:${failures}`,
      kind: "report_failed",
      source: "owner:report-outbox",
      threadId: row.kind === "report" ? row.thread_id : null,
      conversationId: row.conversation_id,
      attemptGeneration: row.kind === "report" ? row.attempt_generation : null,
      detail: { reportId: row.report_id, kind: row.kind, reason },
      createdAt: ctx.now,
    });
    const current = readOutbox(ctx.db, reportId);
    if (
      failures >= REPORT_DELIVERY_ATTEMPTS_MAX &&
      current &&
      (current.state === "pending" || current.state === "offered")
    ) {
      settle(ctx, current, "dropped", "owner:report-outbox", { reason }, "delivery_attempts_exhausted");
      return;
    }
    throw error;
  }
};

const missingReportNote = (
  ctx: OwnerContext,
  thread: ThreadRow,
  report: OutboxRow,
  reason: string,
): void => {
  const current = thread.attempt_generation === report.attempt_generation;
  const requester: Requester =
    report.requester_kind === "agent"
      ? { kind: "agent", threadId: report.requester_id, thread: readThread(ctx.db, report.requester_id) }
      : { kind: "conversation", conversationId: report.requester_id };
  const status = current ? thread.status : report.outcome;
  appendAgentEvent(ctx.db, {
    key: `report_missing:${thread.thread_id}:${report.attempt_generation}`,
    kind: "report_missing",
    source: "owner:report-audit",
    threadId: thread.thread_id,
    conversationId: report.conversation_id,
    attemptGeneration: report.attempt_generation,
    status,
    detail: { reason },
    createdAt: ctx.now,
  });
  const conversationId = requester.kind === "conversation" ? requester.conversationId : conversationOf(thread);
  if (!conversationExists(ctx.db, conversationId)) return;
  queueStellaNote(ctx, {
    noteId: agentReportNoteId("missing", report.report_id),
    conversationId,
    ownerGeneration: report.owner_generation ?? thread.owner_generation ?? "",
    fromThreadId: thread.thread_id,
    text: [
      "[Agent report missing]",
      `description: ${report.description || thread.description}`,
      `thread_id: ${thread.thread_id}`,
      `status: ${status}`,
      requester.kind === "agent"
        ? `problem: it finished, but its report could not be delivered to ${requester.threadId}, the agent that started it (${reason}).`
        : `problem: it finished, but its report could not be delivered (${reason}).`,
      `${report.outcome === "completed" ? "result" : "error"}: ${report.text}`,
    ].join("\n"),
  });
};

/** Handed over already: an agent's report travels as a command, a chat's waits for its offline computer. Both retry there. */
const waitsElsewhere = (db: OwnerDbReader, row: OutboxRow): boolean => {
  if (row.state !== "offered") return false;
  if (row.requester_kind === "agent") {
    const command = reportCommandState(db, row.report_id);
    return command?.state === "pending" || command?.state === "offered";
  }
  return row.target_device_id !== null && deviceWaitScheduled(db, row.target_device_id);
};

const auditReport = async (ctx: OwnerContext, payload: unknown): Promise<void> => {
  const args = payload as { threadId?: unknown; attemptGeneration?: unknown; checks?: unknown } | null;
  if (typeof args?.threadId !== "string" || typeof args.attemptGeneration !== "number") return;
  const checks = typeof args.checks === "number" ? args.checks : 0;
  const thread = readThread(ctx.db, args.threadId);
  if (!thread) return;
  const superseded = thread.attempt_generation !== args.attemptGeneration;
  if (!superseded && thread.origin_delivery_ack_at !== null) return;
  const reportId = agentReportId(thread.thread_id, args.attemptGeneration);
  const row = readOutbox(ctx.db, reportId);
  if (!row || row.state === "delivered") return;
  if (superseded && row.state !== "dropped") return;
  if (row.state === "dropped") {
    const dropped = ctx.db.one<{ detail: string | null }>(
      "SELECT detail FROM agent_workflow_events WHERE event_key = ?",
      `report_dropped:${reportId}`,
    );
    let reason = "delivery kept failing";
    try {
      const detail = JSON.parse(dropped?.detail ?? "{}") as { reason?: unknown };
      if (typeof detail.reason === "string" && detail.reason.trim()) reason = detail.reason.trim().slice(0, 300);
    } catch {
    }
    if (reason !== "conversation_gone" && reason !== "superseded") missingReportNote(ctx, thread, row, reason);
    return;
  }
  if (!ctx.db.one("SELECT 1 AS found FROM owner_jobs WHERE id = ?", deliveryJobId(reportId)) && !waitsElsewhere(ctx.db, row)) {
    scheduleDelivery(ctx.db, reportId, ctx.now);
  }
  if (checks + 1 >= REPORT_AUDIT_CHECKS_MAX) return;
  scheduleAudit(
    ctx.db,
    thread,
    auditAt(ctx.now + Math.min(REPORT_AUDIT_MAX_MS, REPORT_AUDIT_FIRST_MS * 2 ** (checks + 1))),
    checks + 1,
    true,
  );
};

export const queueStellaNote = (
  ctx: Pick<OwnerContext, "db" | "now">,
  args: {
    noteId: string;
    conversationId: string;
    ownerGeneration: string;
    fromThreadId: string;
    text: string;
  },
): void => {
  ctx.db.run(
    `INSERT INTO agent_report_outbox
       (report_id, kind, thread_id, attempt_generation, conversation_id, owner_generation, requester_kind,
        requester_id, outcome, description, agent_type, text, state, attempts, created_at, updated_at)
     VALUES (?, 'note', ?, 0, ?, ?, 'conversation', ?, 'completed', '', '', ?, 'pending', 0, ?, ?)
     ON CONFLICT (report_id) DO NOTHING`,
    args.noteId,
    args.fromThreadId,
    args.conversationId,
    args.ownerGeneration,
    args.conversationId,
    args.text,
    ctx.now,
    ctx.now,
  );
  tellViews(ctx.db, args.fromThreadId, args.conversationId, args.noteId, ctx.now);
  scheduleDelivery(ctx.db, args.noteId, ctx.now);
};

export const queueAgentNote = (
  ctx: Pick<OwnerContext, "db" | "now">,
  args: {
    noteId: string;
    parentThreadId: string;
    conversationId: string;
    ownerGeneration: string;
    fromThreadId: string;
    text: string;
  },
): void => {
  ctx.db.run(
    `INSERT INTO agent_report_outbox
       (report_id, kind, thread_id, attempt_generation, conversation_id, owner_generation, requester_kind,
        requester_id, outcome, description, agent_type, text, state, attempts, created_at, updated_at)
     VALUES (?, 'note', ?, 0, ?, ?, 'agent', ?, 'completed', '', '', ?, 'pending', 0, ?, ?)
     ON CONFLICT (report_id) DO NOTHING`,
    args.noteId,
    args.fromThreadId,
    args.conversationId,
    args.ownerGeneration,
    args.parentThreadId,
    args.text,
    ctx.now,
    ctx.now,
  );
  scheduleDelivery(ctx.db, args.noteId, ctx.now);
};

const acknowledge = (
  ctx: OwnerContext,
  args: { deviceId: string; ownerGeneration: string; reportId: string },
): { acknowledged: boolean } => {
  const deviceId = resolveCurrentDeviceId(ctx.db, args.deviceId);
  const row = readOutbox(ctx.db, args.reportId);
  if (!row || row.owner_generation !== args.ownerGeneration) {
    throw new RpcError(
      "NOT_FOUND",
      "That report is not waiting for this device.",
    );
  }
  if (row.state !== "offered" || row.target_device_id !== deviceId) {
    return { acknowledged: false };
  }
  settle(ctx, row, "delivered", `device:${deviceId}`);
  return { acknowledged: true };
};

const deviceReports = (
  db: OwnerDbReader,
  args: { deviceId: string; ownerGeneration: string },
): DeviceAgentReport[] =>
  db
    .all<OutboxRow>(
      `SELECT * FROM agent_report_outbox
        WHERE target_device_id = ? AND state = 'offered' AND owner_generation = ?
        ORDER BY created_at ASC LIMIT 50`,
      resolveCurrentDeviceId(db, args.deviceId),
      args.ownerGeneration,
    )
    .filter((row) => failureDisposition(db, row) === "send")
    .map((row) => ({
      reportId: row.report_id,
      kind: row.kind,
      threadId: row.thread_id,
      attemptGeneration: row.attempt_generation,
      conversationId: row.requester_id,
      ownerGeneration: row.owner_generation ?? args.ownerGeneration,
      description: row.description,
      agentType: row.agent_type,
      outcome: row.outcome,
      text: withAgentViews(row.text, viewsOf(db, row)),
      createdAt: row.created_at,
    }));

export const deleteConversationAgentReports = (
  db: OwnerDb,
  jobs: OwnerContext["jobs"],
  conversationId: string,
): void => {
  for (const { report_id } of db.all<{ report_id: string }>(
    `SELECT report_id FROM agent_report_outbox WHERE conversation_id = ? OR requester_id = ?
        OR thread_id IN (SELECT thread_id FROM agent_threads WHERE conversation_id = ?)`,
    conversationId,
    conversationId,
    conversationId,
  )) {
    jobs.cancel(deliveryJobId(report_id));
    db.run("DELETE FROM agent_report_outbox WHERE report_id = ?", report_id);
  }
  db.run(
    `DELETE FROM agent_teammate_waits
      WHERE waiter_thread_id IN (SELECT thread_id FROM agent_threads WHERE conversation_id = ?)
         OR teammate_thread_id IN (SELECT thread_id FROM agent_threads WHERE conversation_id = ?)`,
    conversationId,
    conversationId,
  );
};

const id = (max = 256) => string({ min: 1, max });
const noteParser = object({
  ownerGeneration: id(512),
  noteId: id(64),
  conversationId: id(),
  fromThreadId: id(),
  text: string({ min: 1, max: 40_000 }),
  toThreadId: optional(id()),
});

const queueNote = (ctx: OwnerContext, args: ReturnType<typeof noteParser>): { queued: true } => {
  const { toThreadId, ...note } = args;
  if (!toThreadId) {
    queueStellaNote(ctx, note);
    return { queued: true };
  }
  const lead = readThread(ctx.db, toThreadId);
  if (!lead || (lead.conversation_id !== note.conversationId && lead.origin_conversation_id !== note.conversationId)) {
    throw new RpcError("NOT_FOUND", `No agent ${toThreadId} in this conversation.`);
  }
  queueAgentNote(ctx, {
    noteId: note.noteId,
    parentThreadId: lead.thread_id,
    conversationId: lead.conversation_id,
    ownerGeneration: note.ownerGeneration,
    fromThreadId: note.fromThreadId,
    text: note.text,
  });
  return { queued: true };
};

export const AGENT_REPORTS_STOP_MIGRATION = {
  id: "agent-reports.2-stop-replaces-pause",
  statements: [
    `UPDATE agent_threads SET status = 'canceled', error_message = '${AGENT_STOPPED_REASON}' WHERE status = 'paused'`,
    "UPDATE agent_turns SET status = 'canceled' WHERE status = 'paused'",
    "UPDATE agent_commands SET kind = 'stop' WHERE kind = 'pause'",
    `INSERT INTO owner_jobs (id, kind, run_at, payload, attempts)
       SELECT 'agent-report:' || o.report_id, '${AGENT_REPORT_JOB}', 0, json_object('reportId', o.report_id), 0
         FROM agent_report_outbox o
        WHERE o.requester_kind = 'agent' AND o.state = 'pending'
          AND NOT EXISTS (SELECT 1 FROM owner_jobs j WHERE j.id = 'agent-report:' || o.report_id)`,
  ],
};

export const AGENT_REPORTS_CARRY_MIGRATION = {
  id: "agent-reports.3-carried-report",
  statements: ["ALTER TABLE agent_threads ADD COLUMN carried_report TEXT"],
};

export const agentReportsDomain = {
  name: "agent-reports",
  migrations: [
    AGENT_REPORTS_MIGRATION,
    AGENT_REPORTS_STOP_MIGRATION,
    AGENT_REPORTS_CARRY_MIGRATION,
    AGENT_REPORTS_TEAMMATE_WAITS_MIGRATION,
  ],
  calls: {
    "agentReports.note": {
      scope: "owner",
      parse: noteParser,
      handler: queueNote,
    },
    "agentReports.acknowledge": {
      scope: "owner",
      parse: object({
        deviceId: id(),
        ownerGeneration: id(512),
        reportId: id(512),
      }),
      handler: acknowledge,
    },
  },
  views: {
    "agentReports.forDevice": {
      parse: object({ deviceId: id(), ownerGeneration: id(512) }),
      key: "reportId",
      tables: ["agent_report_outbox", "device_successors", "agent_events", "agent_threads", "agent_commands"],
      scopes: () => [{ table: "agent_events", key: "views_told" }],
      read: (ctx, args) => deviceReports(ctx.db, args),
    },
  },
  internal: {
    "agentReports.note": (ctx, raw) => queueNote(ctx, noteParser(raw)),
  },
  jobs: {
    [AGENT_REPORT_JOB]: {
      run: deliver,
      maxAttempts: REPORT_DELIVERY_ATTEMPTS_MAX + 5,
    },
    [AGENT_REPORT_AUDIT_JOB]: {
      run: auditReport,
      maxAttempts: 3,
    },
    [TEAMMATE_WAITERS_JOB]: { run: runTeammateWaiters },
    [TEAMMATE_WAITS_INDEX_JOB]: { run: runTeammateWaitsIndex },
  },
} satisfies OwnerDomain;
