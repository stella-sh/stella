import type { OwnerDb, OwnerDbReader } from "@stella/owner-store/core";

/**
 * What an agent thread owes its starter, as an ordered ledger rather than a flag. Each message from its starter
 * accepted for the thread gets the next sequence number (agent_starter_inputs). An acknowledgment (the cloud
 * accepting the agent's own message to its starter, or a report filed from it) carries the frontier of starter
 * inputs the agent had consumed when it made it, and raises starter_ack to it; nothing ever lowers it. The thread
 * owes while its newest starter input is above starter_ack, so an older reply arriving late, replayed, or after a
 * newer input can never settle the newer one, and replays of either side change nothing.
 *
 * An input is consumed by an attempt when it was delivered to it: a command the attempt admitted, or the one that
 * started it. A reply counts what was consumed before its attempt started plus what its attempt says it had
 * admitted when it sent the reply.
 */
export const STARTER_DEBT_MIGRATION = {
  id: "agent-threads.30-starter-ledger",
  statements: [
    "ALTER TABLE agent_threads ADD COLUMN starter_ack INTEGER",
    `CREATE TABLE agent_starter_inputs (
       input_id TEXT PRIMARY KEY,
       thread_id TEXT NOT NULL,
       seq INTEGER NOT NULL,
       created_at INTEGER NOT NULL
     )`,
    "CREATE UNIQUE INDEX agent_starter_inputs_seq ON agent_starter_inputs (thread_id, seq)",
  ],
};

/** Records a starter input once: a replay of the same input id keeps its first sequence number. */
export const noteStarterInput = (db: OwnerDb, threadId: string, inputId: string, now: number): void => {
  if (db.one("SELECT 1 AS found FROM agent_starter_inputs WHERE input_id = ?", inputId)) return;
  const last = db.one<{ seq: number | null }>("SELECT MAX(seq) AS seq FROM agent_starter_inputs WHERE thread_id = ?", threadId)?.seq ?? 0;
  db.run("INSERT INTO agent_starter_inputs (input_id, thread_id, seq, created_at) VALUES (?, ?, ?, ?)", inputId, threadId, last + 1, now);
};

/**
 * A debt carried in from elsewhere (the computer the agent moved from still owed its starter): it counts as an
 * input none of this thread's acknowledgments so far consumed.
 */
export const noteCarriedStarterDebt = (db: OwnerDb, threadId: string, carryId: string, now: number): void => {
  if (owesStarter(db, threadId)) return;
  noteStarterInput(db, threadId, `carried:${carryId}`, now);
};

const CONSUMED = `CASE WHEN
    (c.state = 'delivered' AND c.delivered_at IS NOT NULL AND c.delivered_at <= ?)
    OR (t.created_at IS NOT NULL AND t.created_at <= ?)
    OR (s.input_id LIKE 'carried:%' AND s.created_at <= ?)
    OR s.input_id IN (SELECT value FROM json_each(?))
  THEN 1 ELSE 0 END`;
/** Inputs that never reach the agent (dropped or superseded before delivery) are owed by nobody. */
const LIVE = "COALESCE(c.state, '') NOT IN ('dropped', 'superseded')";
const INPUTS = `agent_starter_inputs s
  LEFT JOIN agent_commands c ON c.command_id = s.input_id
  LEFT JOIN agent_turns t ON t.client_msg_id = s.input_id AND t.thread_id = s.thread_id`;

/**
 * How far the thread's starter inputs were consumed, as a prefix: the highest sequence number s such that every
 * live input above its acknowledged frontier and up to s had been delivered (or started an attempt) at or before `through`, or is named in
 * `consumed` (the inputs its attempt says it had admitted). An input still waiting to reach the agent holds the
 * frontier below it even when a later one got through first.
 */
export const starterFrontier = (db: OwnerDbReader, threadId: string, through: number, consumed: readonly string[] = []): number => {
  const consumedJson = JSON.stringify(consumed);
  const open = db.one<{ seq: number | null }>(
    `SELECT MIN(s.seq) AS seq FROM ${INPUTS}
      WHERE s.thread_id = ? AND ${LIVE} AND ${CONSUMED} = 0
        AND s.seq > COALESCE((SELECT starter_ack FROM agent_threads WHERE thread_id = s.thread_id), 0)`,
    threadId,
    through,
    through,
    through,
    consumedJson,
  )?.seq;
  if (open !== null && open !== undefined) return open - 1;
  return db.one<{ seq: number | null }>("SELECT MAX(seq) AS seq FROM agent_starter_inputs WHERE thread_id = ?", threadId)?.seq ?? 0;
};

/** Raises the thread's acknowledged frontier; idempotent and order-free. */
export const ackStarter = (db: OwnerDb, threadId: string, frontier: number): void => {
  if (frontier <= 0) return;
  db.run("UPDATE agent_threads SET starter_ack = MAX(COALESCE(starter_ack, 0), ?) WHERE thread_id = ?", frontier, threadId);
};

/** Settles everything the thread was ever asked (a stop). */
export const ackAllStarter = (db: OwnerDb, threadId: string): void => {
  const last = db.one<{ seq: number | null }>("SELECT MAX(seq) AS seq FROM agent_starter_inputs WHERE thread_id = ?", threadId)?.seq ?? 0;
  ackStarter(db, threadId, last);
};

export const owesStarter = (db: OwnerDbReader, threadId: string): boolean =>
  db.one<{ found: number }>(
    `SELECT 1 AS found FROM ${INPUTS}
      WHERE s.thread_id = ? AND ${LIVE}
        AND s.seq > COALESCE((SELECT starter_ack FROM agent_threads WHERE thread_id = ?), 0)
      LIMIT 1`,
    threadId,
    threadId,
  ) !== null;

/** When attempt \`attemptGeneration\` of the thread started, or undefined when it is not recorded. */
export const attemptStartedAt = (db: OwnerDbReader, threadId: string, attemptGeneration: number): number | undefined =>
  db.one<{ created_at: number }>(
    "SELECT created_at FROM agent_turns WHERE thread_id = ? AND attempt_generation = ? ORDER BY created_at ASC LIMIT 1",
    threadId,
    attemptGeneration,
  )?.created_at;

/** When the turn \`turnId\` of the thread started. */
export const turnStartedAt = (db: OwnerDbReader, threadId: string, turnId: string): number | undefined =>
  db.one<{ created_at: number }>("SELECT created_at FROM agent_turns WHERE turn_id = ? AND thread_id = ?", turnId, threadId)?.created_at;