import { REPEATED_ASKS_DESCRIPTION, BACKGROUND_UPKEEP_PREFERENCE_KEY } from "@stella/contracts/upkeep";
import { repeatedAsksBrief, repeatedAsksDue } from "@stella/contracts/repeated-asks";
import { number, object, optional, literal, type Parser } from "../args.js";
import { RpcError } from "../errors.js";
import type { Migration, OwnerContext, OwnerDb, OwnerDbReader, OwnerDomain, ScheduledTurnStarted } from "../registry.js";
import { ScheduledTurnError, scheduledAgentThreadId } from "../scheduled-turn.js";
import { agentChangeHooks } from "./agent-events.js";
import { alwaysOnActive } from "./always-on-eligibility.js";
import { readMainConversationId } from "./conversations.js";
import { memoryIsOpen } from "./home.js";
import { cloudUpkeepModel, placeUpkeep } from "./memory-upkeep.js";
import { accountBackgroundUpkeep, backgroundUpkeepTurnedOnHooks } from "./preferences.js";
import { userTurnSurface } from "./presence.js";
import { ownerZone } from "./schedules.js";

/**
 * "Repeated asks": as the user's messages build up (`repeatedAsksDue`), a routine task reads what they wrote since the
 * last pass into a ledger in memory and turns asks they keep making into schedules, or offers them. This row counts
 * their chat messages since the last pass started; nothing is added to any turn.
 */

export const REPEATED_ASKS_JOB = "home.repeatedAsks";
const JOB_ID = "home.repeatedAsks";
const JOB_PREFIX = "repeated-asks-";
const CHECK_DELAY_MS = 10 * 60_000;
const PENDING_TIMEOUT_MS = 6 * 60 * 60_000;
const RETRY_MS = 3 * 60 * 60_000;

export const REPEATED_ASKS_MIGRATION: Migration = {
  id: "repeatedAsks.1-init",
  statements: [
    `CREATE TABLE repeated_asks (
       id INTEGER PRIMARY KEY CHECK (id = 1),
       messages INTEGER NOT NULL DEFAULT 0,
       since_at INTEGER,
       check_at INTEGER,
       ran_at INTEGER,
       pending_job TEXT,
       pending_thread_id TEXT,
       pending_until INTEGER,
       pending_messages INTEGER,
       last_decision TEXT,
       last_decision_at INTEGER
     )`,
  ],
};

export const REPEATED_ASKS_TABLES = ["repeated_asks"] as const;

type Row = {
  messages: number;
  since_at: number | null;
  check_at: number | null;
  ran_at: number | null;
  pending_job: string | null;
  pending_thread_id: string | null;
  pending_until: number | null;
  pending_messages: number | null;
  last_decision: string | null;
  last_decision_at: number | null;
};

const EMPTY: Row = {
  messages: 0,
  since_at: null,
  check_at: null,
  ran_at: null,
  pending_job: null,
  pending_thread_id: null,
  pending_until: null,
  pending_messages: null,
  last_decision: null,
  last_decision_at: null,
};

const NOT_PENDING = { pending_job: null, pending_thread_id: null, pending_until: null, pending_messages: null } as const;

const readRow = (db: OwnerDbReader): Row =>
  db.one<Row>(
    `SELECT messages, since_at, check_at, ran_at, pending_job, pending_thread_id, pending_until, pending_messages,
            last_decision, last_decision_at
       FROM repeated_asks WHERE id = 1`,
  ) ?? EMPTY;

const writeRow = (db: OwnerDb, row: Row): void => {
  db.run(
    `INSERT INTO repeated_asks (id, messages, since_at, check_at, ran_at, pending_job, pending_thread_id, pending_until,
       pending_messages, last_decision, last_decision_at)
     VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET messages = excluded.messages, since_at = excluded.since_at, check_at = excluded.check_at,
       ran_at = excluded.ran_at, pending_job = excluded.pending_job, pending_thread_id = excluded.pending_thread_id,
       pending_until = excluded.pending_until, pending_messages = excluded.pending_messages,
       last_decision = excluded.last_decision, last_decision_at = excluded.last_decision_at`,
    row.messages,
    row.since_at,
    row.check_at,
    row.ran_at,
    row.pending_job,
    row.pending_thread_id,
    row.pending_until,
    row.pending_messages,
    row.last_decision,
    row.last_decision_at,
  );
};

const log = (event: string, data: Record<string, unknown>): void => console.log(JSON.stringify({ event, ...data }));

const queueCheck = (ctx: Pick<OwnerContext, "jobs">, at: number): void => {
  ctx.jobs.schedule(REPEATED_ASKS_JOB, at, {}, { id: JOB_ID });
};

const decide = (ctx: Pick<OwnerContext, "db" | "jobs" | "now">, row: Row, decision: string, checkAt: number | null): string => {
  writeRow(ctx.db, { ...row, check_at: checkAt, last_decision: decision, last_decision_at: ctx.now });
  if (checkAt !== null) queueCheck(ctx, checkAt);
  log("repeated_asks_decided", { decision, messages: row.messages });
  return decision;
};

/** One of the user's own chat messages: counts toward the next pass, and queues a check once one is due. */
export const noteRepeatedAskTurn = (
  ctx: Pick<OwnerContext, "db" | "jobs" | "now">,
  event: Parameters<typeof userTurnSurface>[0],
): void => {
  if (!userTurnSurface(event)) return;
  const row = readRow(ctx.db);
  const next: Row = { ...row, messages: row.messages + 1, since_at: row.since_at ?? ctx.now };
  const waiting = next.pending_job !== null || (next.check_at !== null && next.check_at > ctx.now);
  if (!waiting && repeatedAsksDue(next.messages, ctx.now - next.since_at!)) {
    next.check_at = ctx.now + CHECK_DELAY_MS;
    queueCheck(ctx, next.check_at);
  }
  writeRow(ctx.db, next);
};

const settle = (db: OwnerDb, now: number, ok: boolean): void => {
  const row = readRow(db);
  if (!row.pending_job) return;
  if (ok) {
    writeRow(db, {
      ...row,
      ...NOT_PENDING,
      messages: Math.max(0, row.messages - (row.pending_messages ?? 0)),
      since_at: row.ran_at ?? now,
      check_at: null,
      last_decision: "ran",
      last_decision_at: now,
    });
    log("repeated_asks_ran", {});
    return;
  }
  writeRow(db, { ...row, ...NOT_PENDING, ran_at: null, check_at: now + RETRY_MS, last_decision: "failed", last_decision_at: now });
  db.run(
    `INSERT INTO owner_jobs (id, kind, run_at, payload, attempts) VALUES (?, ?, ?, '{}', 0)
     ON CONFLICT (id) DO UPDATE SET kind = excluded.kind, run_at = excluded.run_at, attempts = 0`,
    JOB_ID,
    REPEATED_ASKS_JOB,
    now + RETRY_MS,
  );
  log("repeated_asks_failed", {});
};

export const isRepeatedAsksJob = (clientMsgId: string): boolean => clientMsgId.startsWith(JOB_PREFIX);

export const repeatedAsksSettled = (ctx: Pick<OwnerContext, "db" | "now">, clientMsgId: string, state: string): void => {
  if (readRow(ctx.db).pending_job !== clientMsgId) return;
  settle(ctx.db, ctx.now, state === "completed");
};

const AGENT_ENDED = new Set(["completed", "failed", "canceled"]);

agentChangeHooks.push((db, threadId, now) => {
  const row = readRow(db);
  if (!row.pending_job || row.pending_thread_id !== threadId) return;
  const thread = db.one<{ status: string }>("SELECT status FROM agent_threads WHERE thread_id = ?", threadId);
  if (!thread || !AGENT_ENDED.has(thread.status)) return;
  settle(db, now, thread.status === "completed");
});

backgroundUpkeepTurnedOnHooks.push((ctx) => {
  const row = readRow(ctx.db);
  if (row.pending_job !== null || row.since_at === null || !repeatedAsksDue(row.messages, ctx.now - row.since_at)) return;
  writeRow(ctx.db, { ...row, check_at: ctx.now + 60_000 });
  queueCheck(ctx, ctx.now + 60_000);
});

const upkeepOn = (db: OwnerDbReader): boolean =>
  accountBackgroundUpkeep(
    db,
    db.one<{ value: string }>("SELECT value FROM preferences WHERE key = ?", BACKGROUND_UPKEEP_PREFERENCE_KEY)?.value,
  ) === "on";

export const renderRepeatedAsksBrief = (db: OwnerDbReader, now: number): string => {
  const timeZone = ownerZone(db);
  return repeatedAsksBrief({ alwaysOn: alwaysOnActive(db, now), now, ...(timeZone ? { timeZone } : {}) });
};

export const runRepeatedAsksCheck = async (ctx: OwnerContext, options: { force?: boolean } = {}): Promise<string> => {
  let row: Row = { ...readRow(ctx.db), check_at: null };
  if (row.pending_job !== null) {
    if (row.pending_until !== null && ctx.now < row.pending_until) {
      writeRow(ctx.db, { ...row, check_at: row.pending_until });
      queueCheck(ctx, row.pending_until);
      return "pending";
    }
    log("repeated_asks_lost", {});
    row = { ...row, ...NOT_PENDING, ran_at: null };
  }
  const sinceAt = row.since_at ?? ctx.now;
  if (!options.force && !repeatedAsksDue(row.messages, ctx.now - sinceAt)) return decide(ctx, row, "not_due", null);
  if (!upkeepOn(ctx.db)) return decide(ctx, row, "upkeep_off", null);
  if (!memoryIsOpen(ctx.db)) return decide(ctx, row, "memory_off", null);
  const snapshot = await ctx.host.snapshot();
  const conversationId = readMainConversationId(ctx.db);
  if (!snapshot.writable || !conversationId) return decide(ctx, row, "no_chat", ctx.now + RETRY_MS);
  const place = await placeUpkeep(ctx, snapshot, conversationId);
  if ("skipped" in place) return decide(ctx, row, place.skipped, ctx.now + RETRY_MS);
  const latest = readRow(ctx.db);
  if (latest.pending_job !== null) return "pending";
  const clientMsgId = `${JOB_PREFIX}${crypto.randomUUID()}`;
  const pendingUntil = ctx.now + PENDING_TIMEOUT_MS;
  writeRow(ctx.db, {
    ...latest,
    pending_job: clientMsgId,
    pending_thread_id: place.kind === "cloud" ? scheduledAgentThreadId(clientMsgId) : null,
    pending_until: pendingUntil,
    pending_messages: latest.messages,
    ran_at: ctx.now,
    check_at: pendingUntil,
    last_decision: "starting",
    last_decision_at: ctx.now,
  });
  queueCheck(ctx, pendingUntil);
  const cloudModel = place.kind === "cloud" ? await cloudUpkeepModel(ctx, snapshot.execution) : undefined;
  let started: ScheduledTurnStarted;
  try {
    started = await ctx.host.startScheduledTurn({
      ownerGeneration: snapshot.ownerGeneration,
      conversationId,
      clientMsgId,
      prompt: renderRepeatedAsksBrief(ctx.db, ctx.now),
      title: REPEATED_ASKS_DESCRIPTION,
      ...(place.kind === "device" ? { targetDeviceId: place.deviceId } : {}),
      agent: { description: REPEATED_ASKS_DESCRIPTION, ownPlan: true, ...(cloudModel ? { cloudModel } : {}) },
    });
  } catch (error) {
    const admission = error instanceof ScheduledTurnError ? error.admission : "unknown";
    log("repeated_asks_start_failed", { admission, message: error instanceof Error ? error.message : String(error) });
    if (admission === "unknown") return "start_unknown";
    const current = readRow(ctx.db);
    if (current.pending_job !== clientMsgId) return "start_failed";
    return decide(ctx, { ...current, ...NOT_PENDING, ran_at: null }, "start_failed", ctx.now + RETRY_MS);
  }
  const current = readRow(ctx.db);
  if (current.pending_job !== clientMsgId) return "revoked";
  writeRow(ctx.db, {
    ...current,
    pending_thread_id: started.agentThreadId ?? current.pending_thread_id,
    last_decision: "started",
    last_decision_at: ctx.now,
  });
  log("repeated_asks_started", { place: place.kind, messages: current.pending_messages, forced: options.force === true });
  return "started";
};

type Fixture = { messages?: number; sinceAgoMs?: number; pending?: "clear" };

const fixtureArgs: Parser<Fixture> = object({
  messages: optional(number({ min: 0, max: 1_000_000 })),
  sinceAgoMs: optional(number({ min: 0, max: 365 * 24 * 60 * 60_000 })),
  pending: optional(literal("clear")),
});

/** Test-account tooling behind the admin route: read the row, set it up, run a check (force skips the cadence). */
export const repeatedAsksDebug = async (ctx: OwnerContext, raw: unknown): Promise<unknown> => {
  const body = (raw && typeof raw === "object" ? raw : {}) as { action?: unknown; force?: unknown; fixture?: unknown };
  const inspect = () => ({ row: readRow(ctx.db), upkeepOn: upkeepOn(ctx.db), memoryOpen: memoryIsOpen(ctx.db), alwaysOn: alwaysOnActive(ctx.db, ctx.now) });
  if (body.action === "inspect") return inspect();
  if (body.action === "brief") return { brief: renderRepeatedAsksBrief(ctx.db, ctx.now) };
  if (body.action === "check") return { decision: await runRepeatedAsksCheck(ctx, { force: body.force === true }), ...inspect() };
  if (body.action === "fixture") {
    const fixture = fixtureArgs(body.fixture ?? {});
    const row = readRow(ctx.db);
    writeRow(ctx.db, {
      ...row,
      ...(fixture.messages !== undefined ? { messages: fixture.messages } : {}),
      ...(fixture.sinceAgoMs !== undefined ? { since_at: ctx.now - fixture.sinceAgoMs } : {}),
      ...(fixture.pending ? { ...NOT_PENDING, check_at: null } : {}),
    });
    return inspect();
  }
  throw new RpcError("BAD_REQUEST", "action is inspect|check|fixture|brief.");
};

export const repeatedAsksDomain: OwnerDomain = {
  name: "repeatedAsks",
  migrations: [REPEATED_ASKS_MIGRATION],
  calls: {},
  jobs: {
    [REPEATED_ASKS_JOB]: { run: async (ctx) => void (await runRepeatedAsksCheck(ctx)), maxAttempts: 3 },
  },
  internal: {
    "repeatedAsks.debug": (ctx, args) => repeatedAsksDebug(ctx, args),
  },
  purge: (ctx) => {
    ctx.jobs.cancel(JOB_ID);
    for (const table of REPEATED_ASKS_TABLES) ctx.db.run(`DELETE FROM ${table}`);
    return { pending: false };
  },
};