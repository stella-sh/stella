import {
  ALWAYS_ON_CAPABILITY,
  CHATGPT_MODEL_OUT_OF_USAGE_MS,
  REFLECTION_DESCRIPTION,
  REFLECTION_NEXT_DEFAULT_MS,
  REFLECTION_NEXT_MAX_MS,
  REFLECTIONS_PER_DAY_MAX,
  alwaysOnChatGptModel,
  boundReflectionDelay,
  readReflectionNext,
  chatGptModelUsageKey,
  isChatGptUsageLimitText,
  reflectionBrief,
  type ReflectionOutcome,
  type TopTierPlan,
} from "@stella/contracts/always-on";
import { runsOnOwnAccountPlan, type CloudExecutionSelection } from "@stella/contracts/agent-engine";
import { ALWAYS_ON_REFLECTION_START } from "@stella/contracts/turn-plane/turn-start";
import type { AlwaysOnOutcomeCalls, AlwaysOnOutcomeNote } from "@stella/contracts/backend/always-on-outcomes";
import { UPKEEP_MODELS, UPKEEP_REASONING } from "@stella/contracts/upkeep";
import type { MemoryFileInfo } from "@stella/node-shared/memory/memory-client.js";
import { resolveCloudSpawnExecution } from "../../cloud-spawn-model.js";
import { snapshotAllowsCloudSandbox, snapshotAllowsExecution } from "../../owner-gate/support.js";
import { literal, number, object, optional, string, type Parser } from "../args.js";
import { RpcError } from "../errors.js";
import { enforceOwnerRateLimit } from "../rate-limit.js";
import type { Migration, OwnerContext, OwnerDb, OwnerDbReader, OwnerDomain, ScheduledTurnStarted } from "../registry.js";
import { ScheduledTurnError, scheduledAgentThreadId } from "../scheduled-turn.js";
import { agentChangeHooks } from "./agent-events.js";
import { resultTextOf } from "./agent-reports.js";
import { alwaysOnActive, alwaysOnChoice, alwaysOnCloudPlan } from "./always-on-eligibility.js";
import { readMainConversationId } from "./conversations.js";
import { resolveCurrentDeviceId } from "./devices.js";
import { chatGptPlanModels } from "./engines.js";
import { memoryIsOpen, upkeepMemoryFiles } from "./home.js";
import { alwaysOnTurnedOffHooks, alwaysOnTurnedOnHooks } from "./preferences.js";
import { presenceActiveHooks, readPresence } from "./presence.js";
import { isSilentReplyText } from "@stella/contracts/reply-refs";
import { ownerZone, noteMorningBriefInput, noteMorningFinding } from "./schedules.js";

export const REFLECTION_JOB = "alwaysOn.reflection";
const JOB_ID = "alwaysOn.reflection";
const REFLECTION_JOB_PREFIX = "reflection-";
/** How long the user has been away before a due Reflection starts, so its report waits for their return brief. */
export const REFLECTION_IDLE_MS = 30 * 60_000;
/** A Reflection that named no time and finds nothing changed waits up to this long since the last run. */
export const REFLECTION_QUIET_MAX_MS = REFLECTION_NEXT_MAX_MS;
/** A long, quiet choice holds only while it stays quiet: once the user is back, the next one is at most a day after the last. */
const REFLECTION_PULL_IN_MS = 24 * 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const PENDING_TIMEOUT_MS = 6 * 60 * 60_000;
const RETRY_MS = 3 * 60 * 60_000;
const MEMORY_OFF_RECHECK_MS = 24 * 60 * 60_000;
const OUTCOME_ROWS_MAX = 200;
const OUTCOME_KEEP_MS = 90 * 24 * 60 * 60_000;
const OUTCOMES_IN_BRIEF = 20;

export const ALWAYS_ON_MIGRATION: Migration = {
  id: "alwaysOn.1-reflection",
  statements: [
    `CREATE TABLE always_on_reflection (
       id INTEGER PRIMARY KEY CHECK (id = 1),
       ran_at INTEGER,
       prev_ran_at INTEGER,
       check_at INTEGER,
       pending_job TEXT,
       pending_thread_id TEXT,
       pending_until INTEGER,
       memory_sig TEXT,
       last_place TEXT,
       last_decision TEXT,
       last_decision_at INTEGER,
       last_brief TEXT
     )`,
    `CREATE TABLE always_on_outcomes (
       key TEXT PRIMARY KEY,
       kind TEXT NOT NULL,
       ref TEXT NOT NULL,
       sha TEXT,
       made_at INTEGER,
       opens INTEGER NOT NULL DEFAULT 0,
       last_opened_at INTEGER,
       deleted_at INTEGER,
       applied_at INTEGER,
       undone_at INTEGER,
       updated_at INTEGER NOT NULL
     )`,
    "CREATE INDEX always_on_outcomes_recent ON always_on_outcomes (updated_at DESC)",
    "CREATE INDEX always_on_outcomes_by_sha ON always_on_outcomes (sha)",
  ],
};

export const ALWAYS_ON_CHATGPT_USAGE_MIGRATION: Migration = {
  id: "alwaysOn.2-chatgpt-usage",
  statements: [
    `CREATE TABLE always_on_chatgpt_usage (
       model TEXT PRIMARY KEY,
       out_at INTEGER NOT NULL
     )`,
  ],
};

/**
 * Reflection picks its own next time. Rows from the daily cadence keep next_at NULL, which reads as ran_at + 24 h
 * (what they had), and their queued check simply re-decides under the new rules when it fires.
 */
export const ALWAYS_ON_CADENCE_MIGRATION: Migration = {
  id: "alwaysOn.4-cadence",
  statements: [
    "ALTER TABLE always_on_reflection ADD COLUMN next_at INTEGER",
    "ALTER TABLE always_on_reflection ADD COLUMN next_source TEXT",
    "ALTER TABLE always_on_reflection ADD COLUMN next_why TEXT",
    "ALTER TABLE always_on_reflection ADD COLUMN next_asked TEXT",
    "ALTER TABLE always_on_reflection ADD COLUMN starts TEXT",
  ],
};

export const ALWAYS_ON_START_RECEIPT_MIGRATION: Migration = {
  id: "alwaysOn.3-start-receipt",
  statements: [
    "ALTER TABLE always_on_reflection ADD COLUMN pending_state TEXT",
    "ALTER TABLE always_on_reflection ADD COLUMN pending_epoch INTEGER",
    "ALTER TABLE always_on_reflection ADD COLUMN opt_in_epoch INTEGER NOT NULL DEFAULT 0",
    "UPDATE always_on_reflection SET pending_state = 'reserved', pending_epoch = 0 WHERE pending_job IS NOT NULL",
  ],
};

const chatGptModelOfRequested = (requested: string | null | undefined): string | null => {
  const match = /^codex\/([^:]+)/u.exec(requested?.trim() ?? "");
  return match ? match[1]! : null;
};

const noteOutOfUsage = (db: OwnerDb, threadId: string | null, now: number): void => {
  if (!threadId) return;
  const thread = db.one<{ error_message: string | null; requested_model: string | null }>(
    "SELECT error_message, requested_model FROM agent_threads WHERE thread_id = ?",
    threadId,
  );
  const model = chatGptModelOfRequested(thread?.requested_model);
  if (!model || !isChatGptUsageLimitText(thread?.error_message)) return;
  db.run(
    `INSERT INTO always_on_chatgpt_usage (model, out_at) VALUES (?, ?)
     ON CONFLICT (model) DO UPDATE SET out_at = excluded.out_at`,
    chatGptModelUsageKey(model),
    now,
  );
  log("reflection_chatgpt_out_of_usage", { model });
};

const chatGptOutOfUsage = (db: OwnerDbReader, now: number): ReadonlySet<string> =>
  new Set(
    db
      .all<{ model: string }>("SELECT model FROM always_on_chatgpt_usage WHERE out_at > ?", now - CHATGPT_MODEL_OUT_OF_USAGE_MS)
      .map((row) => row.model),
  );

type ReservationState = "reserved" | "admitted";

type ReflectionRow = {
  ran_at: number | null;
  prev_ran_at: number | null;
  check_at: number | null;
  pending_job: string | null;
  pending_thread_id: string | null;
  pending_until: number | null;
  pending_state: ReservationState | null;
  pending_epoch: number | null;
  opt_in_epoch: number;
  memory_sig: string | null;
  last_place: string | null;
  last_decision: string | null;
  last_decision_at: number | null;
  last_brief: string | null;
  /** When the next Reflection is due: chosen by the last one (held to bounds), its retry, or null for ran_at + 24 h. */
  next_at: number | null;
  next_source: NextSource | null;
  next_why: string | null;
  next_asked: string | null;
  /** JSON array of start times within the last 24 h, for the daily cap. */
  starts: string | null;
};

type NextSource = "chosen" | "default" | "retry";

const EMPTY_ROW: ReflectionRow = {
  ran_at: null,
  prev_ran_at: null,
  check_at: null,
  pending_job: null,
  pending_thread_id: null,
  pending_until: null,
  pending_state: null,
  pending_epoch: null,
  opt_in_epoch: 0,
  memory_sig: null,
  last_place: null,
  last_decision: null,
  last_decision_at: null,
  last_brief: null,
  next_at: null,
  next_source: null,
  next_why: null,
  next_asked: null,
  starts: null,
};

const AGENT_ENDED = new Set(["completed", "failed", "canceled"]);

const NOT_PENDING = {
  pending_job: null,
  pending_thread_id: null,
  pending_until: null,
  pending_state: null,
  pending_epoch: null,
} as const;

const readRow = (db: OwnerDbReader): ReflectionRow =>
  db.one<ReflectionRow>(
    `SELECT ran_at, prev_ran_at, check_at, pending_job, pending_thread_id, pending_until, pending_state, pending_epoch,
            opt_in_epoch, memory_sig, last_place, last_decision, last_decision_at, last_brief,
            next_at, next_source, next_why, next_asked, starts
       FROM always_on_reflection WHERE id = 1`,
  ) ?? EMPTY_ROW;

const writeRow = (db: OwnerDb, row: ReflectionRow): void => {
  db.run(
    `INSERT INTO always_on_reflection (id, ran_at, prev_ran_at, check_at, pending_job, pending_thread_id, pending_until,
       pending_state, pending_epoch, memory_sig, last_place, last_decision, last_decision_at, last_brief,
       next_at, next_source, next_why, next_asked, starts)
     VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET ran_at = excluded.ran_at, prev_ran_at = excluded.prev_ran_at, check_at = excluded.check_at,
       pending_job = excluded.pending_job, pending_thread_id = excluded.pending_thread_id,
       pending_until = excluded.pending_until, pending_state = excluded.pending_state,
       pending_epoch = excluded.pending_epoch, memory_sig = excluded.memory_sig, last_place = excluded.last_place,
       last_decision = excluded.last_decision, last_decision_at = excluded.last_decision_at,
       last_brief = excluded.last_brief, next_at = excluded.next_at, next_source = excluded.next_source,
       next_why = excluded.next_why, next_asked = excluded.next_asked, starts = excluded.starts`,
    row.ran_at,
    row.prev_ran_at,
    row.check_at,
    row.pending_job,
    row.pending_thread_id,
    row.pending_until,
    row.pending_state,
    row.pending_epoch,
    row.memory_sig,
    row.last_place,
    row.last_decision,
    row.last_decision_at,
    row.last_brief,
    row.next_at,
    row.next_source,
    row.next_why,
    row.next_asked,
    row.starts,
  );
};

/** When the next Reflection is due: its chosen or retry time, else a day after the last run, else now. */
const nextDue = (row: ReflectionRow): number =>
  row.next_at ?? (row.ran_at === null ? 0 : row.ran_at + REFLECTION_NEXT_DEFAULT_MS);

const startsWithin = (row: ReflectionRow, now: number): number[] => {
  let parsed: unknown;
  try {
    parsed = row.starts ? JSON.parse(row.starts) : [];
  } catch {
    parsed = [];
  }
  return (Array.isArray(parsed) ? parsed : [])
    .filter((at): at is number => typeof at === "number" && Number.isFinite(at) && at > now - DAY_MS && at <= now)
    .sort((a, b) => a - b);
};

/** When the daily cap lets the next Reflection start, or null when it can start now. */
const capFreesAt = (row: ReflectionRow, now: number): number | null => {
  const recent = startsWithin(row, now);
  return recent.length < REFLECTIONS_PER_DAY_MAX ? null : recent[recent.length - REFLECTIONS_PER_DAY_MAX]! + DAY_MS;
};

const withStart = (row: ReflectionRow, now: number): string =>
  JSON.stringify([...startsWithin(row, now), now].slice(-REFLECTIONS_PER_DAY_MAX));

/**
 * A choice longer than a day was made while things were quiet; once the user is active after that run, the next one
 * comes at most a day after it.
 */
const dueAfterActivity = (row: ReflectionRow, activeAt: number | null): number => {
  const due = nextDue(row);
  if (row.ran_at === null || activeAt === null || activeAt <= row.ran_at) return due;
  return Math.min(due, Math.max(row.ran_at + REFLECTION_PULL_IN_MS, activeAt));
};

const log = (event: string, data: Record<string, unknown>): void => console.log(JSON.stringify({ event, ...data }));

const queueCheck = (ctx: Pick<OwnerContext, "db" | "jobs">, row: ReflectionRow, at: number): void => {
  const when = Math.max(0, Math.floor(at));
  writeRow(ctx.db, { ...row, check_at: when });
  ctx.jobs.schedule(REFLECTION_JOB, when, {}, { id: JOB_ID });
};

const decide = (
  ctx: Pick<OwnerContext, "db" | "jobs" | "now" | "ownerId">,
  row: ReflectionRow,
  decision: string,
  nextAt: number | null,
  data: Record<string, unknown> = {},
): string => {
  const next = { ...row, last_decision: decision, last_decision_at: ctx.now, check_at: null };
  if (nextAt === null) writeRow(ctx.db, next);
  else queueCheck(ctx, next, nextAt);
  log("reflection_skipped", { owner: ctx.ownerId.slice(0, 12), reason: decision, nextAt, ...data });
  return decision;
};

export const noteAlwaysOnActivity = (ctx: Pick<OwnerContext, "db" | "jobs" | "now">): void => {
  const row = readRow(ctx.db);
  if (row.pending_job !== null) return;
  const activeAt = readPresence(ctx.db)?.activeAt ?? null;
  const next = Math.max(ctx.now + REFLECTION_IDLE_MS, dueAfterActivity(row, activeAt), capFreesAt(row, ctx.now) ?? 0);
  if (row.check_at !== null && row.check_at > ctx.now && row.check_at <= next) return;
  if (alwaysOnChoice(ctx.db) !== "on") return;
  queueCheck(ctx, row, next);
};

export const alwaysOnTurnedOn = (ctx: Pick<OwnerContext, "db" | "jobs" | "now">): void => {
  const row = readRow(ctx.db);
  if (row.pending_job !== null || (row.check_at !== null && row.check_at > ctx.now)) return;
  queueCheck(ctx, row, ctx.now + 60_000);
};

const queueCheckInDb = (db: OwnerDb, at: number): void => {
  db.run(
    `INSERT INTO owner_jobs (id, kind, run_at, payload, attempts) VALUES (?, ?, ?, '{}', 0)
     ON CONFLICT (id) DO UPDATE SET kind = excluded.kind, run_at = excluded.run_at, attempts = 0`,
    JOB_ID,
    REFLECTION_JOB,
    Math.max(0, Math.floor(at)),
  );
};

alwaysOnTurnedOnHooks.push(alwaysOnTurnedOn, (ctx) => noteMorningBriefInput(ctx));
presenceActiveHooks.push(noteAlwaysOnActivity);

const pendingThreadStatus = (db: OwnerDbReader, row: ReflectionRow): string | null =>
  row.pending_thread_id
    ? (db.one<{ status: string }>("SELECT status FROM agent_threads WHERE thread_id = ?", row.pending_thread_id)?.status ?? null)
    : null;

const cancelDispatch = (ctx: Pick<OwnerContext, "host">, jobId: string, dispatchId: string, reason: string): void => {
  void ctx.host.cancelDeviceAgentTurn({ dispatchId, cancelRequestId: `${jobId}:${reason}`, reason }).catch(() => undefined);
};

const cancelPendingDispatch = (ctx: Pick<OwnerContext, "host">, row: ReflectionRow, reason: string): void => {
  if (!row.pending_job || !row.pending_thread_id || !row.last_place?.startsWith("device:")) return;
  if (row.pending_thread_id === row.pending_job) return;
  cancelDispatch(ctx, row.pending_job, row.pending_thread_id, reason);
};

const reservationAdmitted = (db: OwnerDbReader, row: ReflectionRow): boolean =>
  row.pending_state === "admitted" || pendingThreadStatus(db, row) !== null;

const bumpOptInEpoch = (db: OwnerDb): void => {
  db.run(
    `INSERT INTO always_on_reflection (id, opt_in_epoch) VALUES (1, 1)
     ON CONFLICT (id) DO UPDATE SET opt_in_epoch = always_on_reflection.opt_in_epoch + 1`,
  );
};

export const alwaysOnTurnedOff = (ctx: OwnerContext): void => {
  ctx.jobs.cancel(JOB_ID);
  bumpOptInEpoch(ctx.db);
  const row = readRow(ctx.db);
  const revoked = row.pending_job !== null && !reservationAdmitted(ctx.db, row);
  if (revoked) cancelPendingDispatch(ctx, row, "always_on_turned_off");
  writeRow(ctx.db, {
    ...row,
    ...(revoked ? { ...NOT_PENDING, ran_at: row.prev_ran_at } : {}),
    check_at: null,
    last_decision: "turned_off",
    last_decision_at: ctx.now,
  });
  log("reflection_turned_off", {
    owner: ctx.ownerId.slice(0, 12),
    revoked: revoked ? row.pending_job : null,
    admitted: row.pending_job !== null && !revoked ? row.pending_job : null,
    epoch: row.opt_in_epoch,
  });
};

export type ReflectionStartReceipt = { jobId: string; epoch?: number };
export type ReflectionStartClaim = { admitted: true; replayed: boolean } | { admitted: false; reason: string };

export const claimReflectionStart = (
  ctx: Pick<OwnerContext, "db" | "now" | "ownerId">,
  receipt: ReflectionStartReceipt,
): ReflectionStartClaim => {
  const row = readRow(ctx.db);
  const owner = ctx.ownerId.slice(0, 12);
  const refuse = (reason: string): ReflectionStartClaim => {
    log("reflection_claim_refused", { owner, jobId: receipt.jobId, reason, epoch: receipt.epoch ?? null, current: row.opt_in_epoch });
    return { admitted: false, reason };
  };
  if (row.pending_job !== receipt.jobId) return refuse("revoked");
  if (row.pending_epoch === null || (receipt.epoch !== undefined && receipt.epoch !== row.pending_epoch)) {
    return refuse("stale_receipt");
  }
  if (row.pending_state === "admitted") return { admitted: true, replayed: true };
  if (row.pending_epoch !== row.opt_in_epoch || alwaysOnChoice(ctx.db) !== "on") return refuse("turned_off");
  writeRow(ctx.db, { ...row, pending_state: "admitted", last_decision: "admitted", last_decision_at: ctx.now });
  log("reflection_admitted", { owner, jobId: receipt.jobId, epoch: row.pending_epoch });
  return { admitted: true, replayed: false };
};

const claimArgs = object({
  kind: literal(ALWAYS_ON_REFLECTION_START),
  jobId: string({ min: 1, max: 200 }),
  epoch: number({ int: true, min: 0 }),
});

alwaysOnTurnedOffHooks.push(alwaysOnTurnedOff);

const reportOf = (db: OwnerDbReader, threadId: string | null): string => {
  if (!threadId) return "";
  const thread = db.one<{ result_json: string | null }>("SELECT result_json FROM agent_threads WHERE thread_id = ?", threadId);
  return resultTextOf(thread?.result_json ?? null);
};

type NextPlan = Pick<ReflectionRow, "next_at" | "next_source" | "next_why" | "next_asked">;

/** The next Reflection's time from a finished one's report: its own choice held to bounds, else a day after it ran. */
const planNext = (report: string, ranAt: number | null, now: number): NextPlan => {
  const { choice } = readReflectionNext(report);
  if (!choice) {
    return {
      next_at: Math.max(now + REFLECTION_IDLE_MS, (ranAt ?? now) + REFLECTION_NEXT_DEFAULT_MS),
      next_source: "default",
      next_why: null,
      next_asked: null,
    };
  }
  return {
    next_at: now + boundReflectionDelay(choice.delayMs),
    next_source: "chosen",
    next_why: choice.why ?? null,
    next_asked: choice.asked,
  };
};

const settleWith = (db: OwnerDb, now: number, outcome: "ended" | "failed", report: string): ReflectionRow => {
  const row = readRow(db);
  const failed = outcome === "failed";
  if (failed) noteOutOfUsage(db, row.pending_thread_id, now);
  else if (!isSilentReplyText(readReflectionNext(report).text)) noteMorningFinding(db, now);
  const plan: NextPlan = failed
    ? { next_at: now + RETRY_MS, next_source: "retry", next_why: row.next_why, next_asked: null }
    : planNext(report, row.ran_at, now);
  const checkAt = Math.max(plan.next_at ?? now + RETRY_MS, capFreesAt(row, now) ?? 0);
  const next: ReflectionRow = {
    ...row,
    ...NOT_PENDING,
    ...plan,
    ran_at: failed ? row.prev_ran_at : row.ran_at,
    check_at: checkAt,
    last_decision: failed ? "run_failed" : "run_ended",
    last_decision_at: now,
  };
  writeRow(db, next);
  queueCheckInDb(db, checkAt);
  log(`reflection_${outcome}`, {
    nextSource: plan.next_source,
    asked: plan.next_asked,
    nextInMs: plan.next_at === null ? null : plan.next_at - now,
    checkAt,
  });
  return next;
};

const settle = (db: OwnerDb, now: number, outcome: "ended" | "failed"): void => {
  settleWith(db, now, outcome, outcome === "ended" ? reportOf(db, readRow(db).pending_thread_id) : "");
};

export const isReflectionJob = (clientMsgId: string): boolean => clientMsgId.startsWith(REFLECTION_JOB_PREFIX);

export const reflectionSettled = (ctx: Pick<OwnerContext, "db" | "now">, clientMsgId: string, state: string): void => {
  const row = readRow(ctx.db);
  if (row.pending_job !== clientMsgId) return;
  if (state === "completed") {
    log("reflection_handed_to_computer", {});
    return;
  }
  const status = pendingThreadStatus(ctx.db, row);
  if (status !== null && !AGENT_ENDED.has(status)) return;
  settle(ctx.db, ctx.now, status === "completed" ? "ended" : "failed");
};

agentChangeHooks.push((db, threadId, now) => {
  const row = readRow(db);
  if (!row.pending_job || row.pending_thread_id !== threadId) return;
  const thread = db.one<{ status: string }>("SELECT status FROM agent_threads WHERE thread_id = ?", threadId);
  if (!thread || !AGENT_ENDED.has(thread.status)) return;
  settle(db, now, thread.status === "completed" ? "ended" : "failed");
});

const memorySignature = async (files: readonly MemoryFileInfo[]): Promise<string> => {
  const listed = files
    .map((file) => `${file.path}:${file.sha}`)
    .sort()
    .join("\n");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(listed));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
};

const appKind = (db: OwnerDbReader, id: string): { slug: string; createdAt: number } | null => {
  const row = db.one<{ slug: string; created_at: number; kind: string | null; agent_kind: string | null }>(
    "SELECT slug, created_at, kind, agent_kind FROM view_index WHERE id = ?",
    id,
  );
  return row && (row.kind ?? row.agent_kind) === "app" ? { slug: row.slug, createdAt: row.created_at } : null;
};

const pruneOutcomes = (db: OwnerDb, now: number): void => {
  db.run("DELETE FROM always_on_outcomes WHERE updated_at < ?", now - OUTCOME_KEEP_MS);
  db.run(
    `DELETE FROM always_on_outcomes WHERE key NOT IN
       (SELECT key FROM always_on_outcomes ORDER BY updated_at DESC LIMIT ?)`,
    OUTCOME_ROWS_MAX,
  );
};

const recording = (db: OwnerDbReader, now: number): boolean => {
  try {
    return alwaysOnActive(db, now);
  } catch {
    return false;
  }
};

const APP_JUST_MADE_MS = 10 * 60_000;

export const noteAppMade = (ctx: Pick<OwnerContext, "db" | "jobs" | "now">, id: string, madeNow = false): void => {
  if (!recording(ctx.db, ctx.now)) return;
  const app = appKind(ctx.db, id);
  if (!app) return;
  if (!madeNow && ctx.now - app.createdAt > APP_JUST_MADE_MS) return;
  const key = `app:${id}`;
  if (ctx.db.one<{ key: string }>("SELECT key FROM always_on_outcomes WHERE key = ?", key)) return;
  ctx.db.run(
    `INSERT INTO always_on_outcomes (key, kind, ref, made_at, opens, updated_at) VALUES (?, 'app', ?, ?, 0, ?)`,
    key,
    app.slug,
    madeNow ? ctx.now : app.createdAt,
    ctx.now,
  );
  pruneOutcomes(ctx.db, ctx.now);
  noteAlwaysOnActivity(ctx);
};

const noteAppOpened = (db: OwnerDb, now: number, id: string): boolean => {
  const app = appKind(db, id);
  if (!app) return false;
  db.run(
    `INSERT INTO always_on_outcomes (key, kind, ref, made_at, opens, last_opened_at, updated_at)
     VALUES (?, 'app', ?, ?, 1, ?, ?)
     ON CONFLICT (key) DO UPDATE SET ref = excluded.ref, opens = always_on_outcomes.opens + 1,
       last_opened_at = excluded.last_opened_at, updated_at = excluded.updated_at`,
    `app:${id}`,
    app.slug,
    app.createdAt,
    now,
    now,
  );
  return true;
};

export const noteAppLeft = (ctx: Pick<OwnerContext, "db" | "jobs" | "now">, id: string): void => {
  if (!recording(ctx.db, ctx.now)) return;
  const app = appKind(ctx.db, id);
  if (!app) return;
  ctx.db.run(
    `INSERT INTO always_on_outcomes (key, kind, ref, made_at, deleted_at, updated_at)
     VALUES (?, 'app', ?, ?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET deleted_at = excluded.deleted_at, updated_at = excluded.updated_at`,
    `app:${id}`,
    app.slug,
    app.createdAt,
    ctx.now,
    ctx.now,
  );
  pruneOutcomes(ctx.db, ctx.now);
  noteAlwaysOnActivity(ctx);
};

const noteDraftApplied = (db: OwnerDb, now: number, draft: string, sha: string): void => {
  db.run(
    `INSERT INTO always_on_outcomes (key, kind, ref, sha, applied_at, updated_at)
     VALUES (?, 'draft', ?, ?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET sha = excluded.sha, applied_at = excluded.applied_at, undone_at = NULL,
       updated_at = excluded.updated_at`,
    `draft:${draft}`,
    draft,
    sha,
    now,
    now,
  );
};

const noteDraftUndone = (db: OwnerDb, now: number, sha: string): void => {
  const known = db.one<{ key: string }>("SELECT key FROM always_on_outcomes WHERE sha = ? ORDER BY updated_at DESC LIMIT 1", sha);
  if (known) {
    db.run("UPDATE always_on_outcomes SET undone_at = ?, updated_at = ? WHERE key = ?", now, now, known.key);
    return;
  }
  db.run(
    `INSERT INTO always_on_outcomes (key, kind, ref, sha, undone_at, updated_at) VALUES (?, 'draft', ?, ?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET undone_at = excluded.undone_at, updated_at = excluded.updated_at`,
    `draft-sha:${sha}`,
    sha.slice(0, 12),
    sha,
    now,
    now,
  );
};

const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/u;
const DRAFT_NAME = /^[\w./-]{1,160}$/u;
const VIEW_ID = /^[\w.:/-]{3,300}$/u;

const shaArg = string({ min: 40, max: 64, pattern: SHA });
const appOpenedArgs = object({ event: literal("appOpened"), id: string({ min: 3, max: 300, pattern: VIEW_ID }) });
const draftAppliedArgs = object({ event: literal("draftApplied"), draft: string({ min: 1, max: 160, pattern: DRAFT_NAME }), sha: shaArg });
const draftUndoneArgs = object({ event: literal("draftUndone"), sha: shaArg });

const noteArgs: Parser<AlwaysOnOutcomeNote> = (value) => {
  const event = (value as { event?: unknown } | null)?.event;
  if (event === "appOpened") return appOpenedArgs(value);
  if (event === "draftApplied") return draftAppliedArgs(value);
  if (event === "draftUndone") return draftUndoneArgs(value);
  throw new RpcError("BAD_REQUEST", "event is appOpened, draftApplied or draftUndone.");
};

const noteOutcome = (
  ctx: OwnerContext,
  args: AlwaysOnOutcomeNote,
): AlwaysOnOutcomeCalls["alwaysOn.noteOutcome"]["result"] => {
  enforceOwnerRateLimit(ctx.db, ctx.now, "alwaysOn.noteOutcome", { count: 120, windowMs: 60 * 60_000 }, "Too many outcome notes. Please wait a moment.");
  if (!recording(ctx.db, ctx.now)) return { recorded: false };
  let recorded = true;
  if (args.event === "appOpened") recorded = noteAppOpened(ctx.db, ctx.now, args.id);
  else if (args.event === "draftApplied") noteDraftApplied(ctx.db, ctx.now, args.draft, args.sha);
  else noteDraftUndone(ctx.db, ctx.now, args.sha);
  if (recorded) {
    pruneOutcomes(ctx.db, ctx.now);
    noteAlwaysOnActivity(ctx);
  }
  return { recorded };
};

type OutcomeRow = {
  kind: string;
  ref: string;
  made_at: number | null;
  opens: number;
  last_opened_at: number | null;
  deleted_at: number | null;
  applied_at: number | null;
  undone_at: number | null;
  updated_at: number;
};

export const readOutcomes = (db: OwnerDbReader, now: number, limit = OUTCOMES_IN_BRIEF): ReflectionOutcome[] =>
  db
    .all<OutcomeRow>(
      `SELECT kind, ref, made_at, opens, last_opened_at, deleted_at, applied_at, undone_at, updated_at
         FROM always_on_outcomes WHERE updated_at >= ? ORDER BY updated_at DESC LIMIT ?`,
      now - OUTCOME_KEEP_MS,
      limit,
    )
    .map((row) => ({
      kind: row.kind === "draft" ? "draft" : "app",
      ref: row.ref,
      ...(row.made_at !== null ? { madeAt: row.made_at } : {}),
      ...(row.opens > 0 ? { opens: row.opens } : {}),
      ...(row.last_opened_at !== null ? { lastOpenedAt: row.last_opened_at } : {}),
      ...(row.deleted_at !== null ? { deletedAt: row.deleted_at } : {}),
      ...(row.applied_at !== null ? { appliedAt: row.applied_at } : {}),
      ...(row.undone_at !== null ? { undoneAt: row.undone_at } : {}),
    }));

const outcomesSince = (db: OwnerDbReader, since: number): number =>
  db.one<{ n: number }>("SELECT COUNT(*) AS n FROM always_on_outcomes WHERE updated_at > ?", since)?.n ?? 0;

export const renderReflectionBrief = (db: OwnerDbReader, now: number, lastRanAt: number | null): string => {
  const timeZone = ownerZone(db);
  const row = readRow(db);
  return reflectionBrief({
    now,
    ...(lastRanAt !== null ? { lastRanAt } : {}),
    ...(row.next_source === "chosen" && row.next_why ? { lastWhy: row.next_why } : {}),
    outcomes: readOutcomes(db, now),
    ...(timeZone ? { timeZone } : {}),
  });
};

type CloudPlan = Extract<TopTierPlan, "claude-max" | "chatgpt">;
type Place =
  | { kind: "device"; deviceId: string }
  | { kind: "cloud"; plan: CloudPlan; model: string; execution: CloudExecutionSelection };
type Snapshot = Awaited<ReturnType<OwnerContext["host"]["snapshot"]>>;

const cloudReflectionModel = async (ctx: OwnerContext, plan: CloudPlan): Promise<string | null> => {
  if (plan === "claude-max") return `claude-code/${UPKEEP_MODELS["claude-code"]}:${UPKEEP_REASONING}`;
  const model = alwaysOnChatGptModel(await chatGptPlanModels(ctx), chatGptOutOfUsage(ctx.db, ctx.now));
  return model ? `codex/${model}:${UPKEEP_REASONING}` : null;
};

const ownPlanExecution = (snapshot: Snapshot, model: string): CloudExecutionSelection | null => {
  let execution: CloudExecutionSelection;
  try {
    execution = resolveCloudSpawnExecution(model, snapshot.execution);
  } catch {
    return null;
  }
  if (!runsOnOwnAccountPlan(execution) || !snapshotAllowsExecution(snapshot, execution)) return null;
  if (execution.engine === "anthropic" && !snapshotAllowsCloudSandbox(snapshot)) return null;
  return execution;
};

const placeReflection = async (
  ctx: OwnerContext,
  snapshot: Snapshot,
  conversationId: string,
): Promise<Place | { skipped: string }> => {
  const devices = (await ctx.host.deviceDestinations()).filter(
    (device) =>
      device.online &&
      device.remoteExecutionEnabled &&
      device.remoteExecution !== "declined" &&
      device.availability?.ready !== false &&
      device.availability?.capabilities?.includes(ALWAYS_ON_CAPABILITY),
  );
  if (devices.length) {
    const target = await ctx.host
      .agentReportTarget({ conversationId, ownerGeneration: snapshot.ownerGeneration })
      .catch(() => null);
    const holder = target?.kind === "device" ? resolveCurrentDeviceId(ctx.db, target.deviceId) : null;
    const chosen = devices.find((device) => device.deviceId === holder) ?? devices[0]!;
    return { kind: "device", deviceId: chosen.deviceId };
  }
  const plan = alwaysOnCloudPlan(ctx);
  if (plan !== "claude-max" && plan !== "chatgpt") return { skipped: "no_top_tier_place" };
  const model = await cloudReflectionModel(ctx, plan);
  if (!model) return { skipped: "chatgpt_out_of_usage" };
  const execution = ownPlanExecution(snapshot, model);
  if (!execution) return { skipped: "cloud_plan_unusable" };
  return { kind: "cloud", plan, model, execution };
};

const stillAllowed = (ctx: OwnerContext, place: Place): string | null => {
  if (alwaysOnChoice(ctx.db) !== "on") return "turned_off";
  if (!memoryIsOpen(ctx.db)) return "memory_off";
  if (place.kind === "cloud" && alwaysOnCloudPlan(ctx) !== place.plan) return "plan_changed";
  return null;
};

const reconcilePending = (ctx: OwnerContext, row: ReflectionRow): string => {
  const status = pendingThreadStatus(ctx.db, row);
  if (status !== null && !AGENT_ENDED.has(status)) {
    const until = ctx.now + PENDING_TIMEOUT_MS;
    queueCheck(ctx, { ...row, pending_until: until }, until);
    log("reflection_still_running", { owner: ctx.ownerId.slice(0, 12), status });
    return "pending";
  }
  if (status === null) cancelPendingDispatch(ctx, row, "reflection_timeout");
  settle(ctx.db, ctx.now, status === "completed" ? "ended" : "failed");
  log("reflection_reconciled", { owner: ctx.ownerId.slice(0, 12), status });
  return status === null ? "never_started" : status === "completed" ? "run_ended" : "run_failed";
};

export type ReflectionCheckOptions = { force?: boolean };

export const runReflectionCheck = async (
  ctx: OwnerContext,
  files: readonly MemoryFileInfo[] | null,
  options: ReflectionCheckOptions = {},
): Promise<string> => {
  const row: ReflectionRow = { ...readRow(ctx.db), check_at: null };
  const owner = ctx.ownerId.slice(0, 12);
  const epoch = row.opt_in_epoch;
  if (row.pending_job !== null) {
    if (row.pending_until !== null && ctx.now < row.pending_until) {
      queueCheck(ctx, row, row.pending_until);
      log("reflection_skipped", { owner, reason: "pending" });
      return "pending";
    }
    return reconcilePending(ctx, row);
  }
  if (alwaysOnChoice(ctx.db) !== "on") return decide(ctx, row, "turned_off", null);
  const force = options.force === true;
  const activeAt = readPresence(ctx.db)?.activeAt ?? null;
  const due = dueAfterActivity(row, activeAt);
  if (!force && ctx.now < due) return decide(ctx, row, "not_due", due, { source: row.next_source ?? "default" });
  const capFree = capFreesAt(row, ctx.now);
  if (!force && capFree !== null) return decide(ctx, row, "daily_cap", capFree);
  if (!force && activeAt !== null && ctx.now - activeAt < REFLECTION_IDLE_MS) {
    return decide(ctx, row, "user_active", activeAt + REFLECTION_IDLE_MS);
  }
  if (!memoryIsOpen(ctx.db)) return decide(ctx, row, "memory_off", ctx.now + MEMORY_OFF_RECHECK_MS);
  if (!files) return decide(ctx, row, "memory_unavailable", ctx.now + RETRY_MS);
  const memorySig = await memorySignature(files);
  // A time Reflection chose stands (it may be waiting on mail or a date); only the default day is skipped when quiet.
  if (!force && row.next_source !== "chosen" && row.ran_at !== null && ctx.now - row.ran_at < REFLECTION_QUIET_MAX_MS) {
    const quiet =
      (activeAt === null || activeAt <= row.ran_at) &&
      memorySig === row.memory_sig &&
      outcomesSince(ctx.db, row.ran_at) === 0;
    if (quiet) return decide(ctx, row, "quiet", row.ran_at + REFLECTION_QUIET_MAX_MS);
  }
  const snapshot = await ctx.host.snapshot();
  const conversationId = readMainConversationId(ctx.db);
  if (!snapshot.writable || !conversationId) return decide(ctx, row, "no_chat", ctx.now + RETRY_MS);
  const place = await placeReflection(ctx, snapshot, conversationId);
  if ("skipped" in place) return decide(ctx, { ...readRow(ctx.db), check_at: null }, place.skipped, ctx.now + RETRY_MS);
  const latest = readRow(ctx.db);
  if (latest.pending_job !== null) return "pending";
  if (latest.opt_in_epoch !== epoch) {
    log("reflection_skipped", { owner, reason: "opt_in_changed", epoch, current: latest.opt_in_epoch });
    return "opt_in_changed";
  }
  const refused = stillAllowed(ctx, place);
  if (refused) return decide(ctx, { ...latest, check_at: null }, refused, refused === "turned_off" ? null : ctx.now + RETRY_MS);
  const clientMsgId = `${REFLECTION_JOB_PREFIX}${crypto.randomUUID()}`;
  const pendingUntil = ctx.now + PENDING_TIMEOUT_MS;
  const prompt = renderReflectionBrief(ctx.db, ctx.now, latest.ran_at);
  queueCheck(
    ctx,
    {
      ...latest,
      pending_job: clientMsgId,
      pending_thread_id: place.kind === "cloud" ? scheduledAgentThreadId(clientMsgId) : clientMsgId,
      pending_until: pendingUntil,
      pending_state: "reserved",
      pending_epoch: epoch,
      prev_ran_at: latest.ran_at,
      ran_at: ctx.now,
      starts: withStart(latest, ctx.now),
      memory_sig: memorySig,
      last_place: place.kind === "cloud" ? `cloud:${place.plan}` : `device:${place.deviceId}`,
      last_decision: "starting",
      last_decision_at: ctx.now,
      last_brief: prompt,
    },
    pendingUntil,
  );
  let started: ScheduledTurnStarted;
  try {
    started = await ctx.host.startScheduledTurn({
      ownerGeneration: snapshot.ownerGeneration,
      conversationId,
      clientMsgId,
      prompt,
      title: REFLECTION_DESCRIPTION,
      reservation: { kind: ALWAYS_ON_REFLECTION_START, jobId: clientMsgId, epoch },
      ...(place.kind === "device"
        ? { targetDeviceId: place.deviceId, computerOnly: { ownDevice: false }, requiredCapabilities: [ALWAYS_ON_CAPABILITY] }
        : { execution: place.execution }),
      agent: {
        description: REFLECTION_DESCRIPTION,
        ownPlan: true,
        topTier: true,
        ...(place.kind === "cloud" ? { cloudModel: place.model } : {}),
      },
    });
  } catch (error) {
    const admission = error instanceof ScheduledTurnError ? error.admission : "unknown";
    log("reflection_start_failed", { owner, admission, message: error instanceof Error ? error.message : String(error) });
    if (admission === "unknown") return "start_unknown";
    const current = readRow(ctx.db);
    if (current.pending_job !== clientMsgId) return "start_failed";
    return decide(ctx, { ...current, ...NOT_PENDING, ran_at: current.prev_ran_at }, "start_failed", ctx.now + RETRY_MS);
  }
  const current = readRow(ctx.db);
  if (current.pending_job !== clientMsgId) {
    if (place.kind === "device" && started.dispatchId) cancelDispatch(ctx, clientMsgId, started.dispatchId, "reflection_revoked");
    log("reflection_start_revoked", { owner, place: place.kind, jobId: clientMsgId });
    return "revoked";
  }
  const threadId = started.agentThreadId ?? started.dispatchId ?? current.pending_thread_id;
  const confirmed = { ...current, pending_thread_id: threadId, last_decision: "started", last_decision_at: ctx.now };
  writeRow(ctx.db, confirmed);
  log("reflection_started", { owner, place: place.kind, forced: force });
  const status = pendingThreadStatus(ctx.db, confirmed);
  if (status !== null && AGENT_ENDED.has(status)) settle(ctx.db, ctx.now, status === "completed" ? "ended" : "failed");
  return "started";
};
type DebugFixture = {
  ranAgoMs?: number | null;
  activeAgoMs?: number;
  memorySig?: "clear";
  pending?: "clear";
  choice?: "on" | "off";
  outcomes?: "clear";
  pendingExpired?: true;
  pendingThreadId?: string;
  /** Start times, as ms ago, for the daily cap. */
  startsAgoMs?: number[];
  /** "clear" makes the row read like one from the daily cadence: no chosen time, no start log. */
  next?: "clear";
};

const fixtureOf = (value: unknown): DebugFixture => {
  const raw = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const ms = (key: string) => (typeof raw[key] === "number" && Number.isFinite(raw[key]) ? (raw[key] as number) : undefined);
  return {
    ...(raw.ranAgoMs === null ? { ranAgoMs: null } : ms("ranAgoMs") !== undefined ? { ranAgoMs: ms("ranAgoMs")! } : {}),
    ...(ms("activeAgoMs") !== undefined ? { activeAgoMs: ms("activeAgoMs")! } : {}),
    ...(raw.memorySig === "clear" ? { memorySig: "clear" as const } : {}),
    ...(raw.pending === "clear" ? { pending: "clear" as const } : {}),
    ...(raw.choice === "on" || raw.choice === "off" ? { choice: raw.choice } : {}),
    ...(raw.outcomes === "clear" ? { outcomes: "clear" as const } : {}),
    ...(raw.pendingExpired === true ? { pendingExpired: true as const } : {}),
    ...(typeof raw.pendingThreadId === "string" ? { pendingThreadId: raw.pendingThreadId.slice(0, 200) } : {}),
    ...(Array.isArray(raw.startsAgoMs)
      ? { startsAgoMs: raw.startsAgoMs.filter((ms): ms is number => typeof ms === "number" && Number.isFinite(ms)).slice(0, 10) }
      : {}),
    ...(raw.next === "clear" ? { next: "clear" as const } : {}),
  };
};

const inspect = (db: OwnerDbReader) => {
  const row = readRow(db);
  return {
    choice: alwaysOnChoice(db),
    cloudPlan: alwaysOnCloudPlan({ db }),
    presence: readPresence(db),
    timeZone: ownerZone(db) ?? null,
    reflection: { ...row, last_brief: row.last_brief ? `${row.last_brief.length} chars` : null },
    cadence: {
      nextDue: dueAfterActivity(row, readPresence(db)?.activeAt ?? null),
      source: row.next_source ?? "default",
      startsLast24h: startsWithin(row, Date.now()).length,
      capFreesAt: capFreesAt(row, Date.now()),
    },
    outcomes: readOutcomes(db, Date.now(), OUTCOME_ROWS_MAX),
  };
};

export const alwaysOnDebug = async (
  ctx: OwnerContext,
  raw: unknown,
  files: () => Promise<readonly MemoryFileInfo[] | null>,
): Promise<unknown> => {
  const action = (raw as { action?: unknown } | null)?.action;
  if (action === "inspect") {
    const devices = (await ctx.host.deviceDestinations().catch(() => [])).map((device) => ({
      deviceId: device.deviceId,
      online: device.online,
      remoteExecution: device.remoteExecution,
      ready: device.availability?.ready ?? null,
      alwaysOnCapability: device.availability?.capabilities?.includes(ALWAYS_ON_CAPABILITY) ?? false,
    }));
    return { ...inspect(ctx.db), devices, memoryOpen: memoryIsOpen(ctx.db) };
  }
  if (action === "brief") return { lastBrief: readRow(ctx.db).last_brief, next: renderReflectionBrief(ctx.db, ctx.now, readRow(ctx.db).ran_at) };
  if (action === "check") {
    const force = (raw as { force?: unknown }).force === true;
    const decision = await runReflectionCheck(ctx, await files(), { force });
    return { decision, ...inspect(ctx.db) };
  }
  if (action === "fixture") {
    const fixture = fixtureOf((raw as { fixture?: unknown }).fixture);
    const row = readRow(ctx.db);
    writeRow(ctx.db, {
      ...row,
      ...(fixture.ranAgoMs !== undefined ? { ran_at: fixture.ranAgoMs === null ? null : ctx.now - fixture.ranAgoMs } : {}),
      ...(fixture.memorySig ? { memory_sig: null } : {}),
      ...(fixture.pending ? NOT_PENDING : {}),
      ...(fixture.pendingThreadId
        ? {
            pending_job: `${REFLECTION_JOB_PREFIX}fixture`,
            pending_thread_id: fixture.pendingThreadId,
            pending_until: ctx.now + PENDING_TIMEOUT_MS,
            pending_state: "reserved" as const,
            pending_epoch: row.opt_in_epoch,
          }
        : {}),
      ...(fixture.pendingExpired ? { pending_until: ctx.now - 1 } : {}),
      ...(fixture.startsAgoMs ? { starts: JSON.stringify(fixture.startsAgoMs.map((ms) => ctx.now - ms)) } : {}),
      ...(fixture.next ? { next_at: null, next_source: null, next_why: null, next_asked: null, starts: null } : {}),
    });
    if (fixture.activeAgoMs !== undefined) {
      ctx.db.run(
        `INSERT INTO user_presence (id, active_at, surface, label) VALUES (1, ?, 'desktop', 'a computer')
         ON CONFLICT (id) DO UPDATE SET active_at = excluded.active_at`,
        ctx.now - fixture.activeAgoMs,
      );
    }
    if (fixture.choice) {
      ctx.db.run(
        `INSERT INTO preferences (key, value, updated_at) VALUES ('always_on', ?, ?)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        fixture.choice,
        ctx.now,
      );
    }
    if (fixture.outcomes) ctx.db.run("DELETE FROM always_on_outcomes");
    return inspect(ctx.db);
  }
  if (action === "end") {
    // A finished Reflection's report through the same path a real one takes when its thread ends.
    const report = (raw as { report?: unknown }).report;
    const failed = (raw as { outcome?: unknown }).outcome === "failed";
    const text = typeof report === "string" ? report.slice(0, 20_000) : "";
    settleWith(ctx.db, ctx.now, failed ? "failed" : "ended", text);
    return { filedReport: readReflectionNext(text).text, ...inspect(ctx.db) };
  }
  throw new RpcError("BAD_REQUEST", "action is inspect|check|fixture|brief|end.");
};

export const ALWAYS_ON_TABLES = ["always_on_reflection", "always_on_outcomes", "always_on_chatgpt_usage"] as const;

export const alwaysOnDomain = {
  name: "alwaysOn",
  migrations: [ALWAYS_ON_MIGRATION, ALWAYS_ON_CHATGPT_USAGE_MIGRATION, ALWAYS_ON_START_RECEIPT_MIGRATION, ALWAYS_ON_CADENCE_MIGRATION],
  calls: {
    "alwaysOn.noteOutcome": {
      scope: "owner",
      parse: noteArgs,
      handler: noteOutcome,
    },
  },
  jobs: {
    [REFLECTION_JOB]: { run: async (ctx) => void (await runReflectionCheck(ctx, await upkeepMemoryFiles(ctx))), maxAttempts: 3 },
  },
  internal: {
    "alwaysOn.debug": (ctx, args) => alwaysOnDebug(ctx, args, () => upkeepMemoryFiles(ctx)),
    "alwaysOn.claimStart": (ctx, args) => {
      const receipt = claimArgs(args);
      return claimReflectionStart(ctx, { jobId: receipt.jobId, epoch: receipt.epoch });
    },
  },
  purge: (ctx) => {
    ctx.jobs.cancel(JOB_ID);
    for (const table of ALWAYS_ON_TABLES) ctx.db.run(`DELETE FROM ${table}`);
    return { pending: false };
  },
} satisfies OwnerDomain;