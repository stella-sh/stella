import type { OwnerDb, OwnerDbReader } from "@stella/owner-store/core";

/**
 * What an agent thread owes its starter, as an ordered ledger rather than a flag. Each message from its starter
 * accepted for the thread gets the next sequence number (agent_starter_inputs). An acknowledgment (the cloud
 * accepting the agent's own message to its starter, a report filed for one of its attempts, a stop, or a settled
 * move) raises starter_ack to the prefix of inputs it is credited with; nothing ever lowers it. The thread owes
 * while a live starter input is above starter_ack, so an older reply arriving late, replayed, or after a newer
 * input can never settle the newer one, and replays of either side change nothing.
 *
 * Credit is a frozen cut, never a clock. The owner keeps a per-thread counter (starter_clock) and stamps each input
 * with the counter value at the moment it reached the agent (consumed_mark: delivered, admitted by an attempt, or
 * the input that started a turn); every turn records the counter when it started (agent_turns.starter_cut). An
 * acknowledgment is credited with the inputs consumed at or before the cut of the turn or attempt it came from, plus
 * exactly the input ids its sender says it had admitted (and, for a whole attempt, the inputs that attempt
 * admitted). The owner store runs one write at a time, so two consumptions never share a counter value and an
 * input that reaches the agent after a cut is never inside it, however close in time.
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
export const noteStarterInput = (db: OwnerDb, threadId: string, inputId: string, now: number): boolean => {
  if (db.one("SELECT 1 AS found FROM agent_starter_inputs WHERE input_id = ?", inputId)) return false;
  const last = db.one<{ seq: number | null }>("SELECT MAX(seq) AS seq FROM agent_starter_inputs WHERE thread_id = ?", threadId)?.seq ?? 0;
  db.run("INSERT INTO agent_starter_inputs (input_id, thread_id, seq, created_at) VALUES (?, ?, ?, ?)", inputId, threadId, last + 1, now);
  return true;
};

/** Takes back an input noted for a message that was never accepted (no command was recorded for it). */
export const forgetStarterInput = (db: OwnerDb, inputId: string): void => {
  db.run(
    `DELETE FROM agent_starter_inputs WHERE input_id = ? AND consumed_mark IS NULL
       AND NOT EXISTS (SELECT 1 FROM agent_commands WHERE command_id = ?)`,
    inputId,
    inputId,
  );
};

const tick = (db: OwnerDb, threadId: string): number => {
  db.run("UPDATE agent_threads SET starter_clock = COALESCE(starter_clock, 0) + 1 WHERE thread_id = ?", threadId);
  return db.one<{ clock: number | null }>("SELECT starter_clock AS clock FROM agent_threads WHERE thread_id = ?", threadId)?.clock ?? 0;
};

/**
 * Stamps a starter input as consumed (it reached the agent) with the thread's next counter value, once. `attempt`
 * is the attempt that took it in when that attempt itself says so (it admitted it, or it started with it).
 */
export const markStarterConsumed = (db: OwnerDb, inputId: string, attempt: number | null): void => {
  const input = db.one<{ thread_id: string; consumed_mark: number | null }>(
    "SELECT thread_id, consumed_mark FROM agent_starter_inputs WHERE input_id = ?",
    inputId,
  );
  if (!input || input.consumed_mark !== null) return;
  db.run(
    "UPDATE agent_starter_inputs SET consumed_mark = ?, consumed_attempt = ? WHERE input_id = ? AND consumed_mark IS NULL",
    tick(db, input.thread_id),
    attempt,
    inputId,
  );
};

/**
 * An attempt's own word that it admitted a starter input into its run (its receipt or its result): stamps it consumed
 * if nothing had yet, and records that attempt as having read it, so that attempt's report answers it.
 */
export const noteStarterAdmitted = (db: OwnerDb, threadId: string, inputId: string, attempt: number): void => {
  if (!db.one("SELECT 1 AS found FROM agent_starter_inputs WHERE input_id = ? AND thread_id = ?", inputId, threadId)) return;
  markStarterConsumed(db, inputId, attempt);
  db.run("UPDATE agent_starter_inputs SET consumed_attempt = ? WHERE input_id = ? AND consumed_attempt IS NULL", attempt, inputId);
};

/** Freezes what a turn starts having read: the input that started it, and everything consumed before it. */
export const freezeTurnCut = (
  db: OwnerDb,
  turn: { turnId: string; threadId: string; clientMsgId?: string | null; attempt?: number | null },
): void => {
  if (db.one("SELECT 1 AS found FROM agent_turns WHERE turn_id = ? AND starter_cut IS NOT NULL", turn.turnId)) return;
  if (turn.clientMsgId) markStarterConsumed(db, turn.clientMsgId, turn.attempt ?? null);
  db.run(
    "UPDATE agent_turns SET starter_cut = ? WHERE turn_id = ? AND starter_cut IS NULL",
    db.one<{ clock: number | null }>("SELECT starter_clock AS clock FROM agent_threads WHERE thread_id = ?", turn.threadId)?.clock ?? 0,
    turn.turnId,
  );
};

/**
 * A debt carried in from elsewhere (the computer the agent moved from still owed its starter): an input the agent
 * has already read, so the first acknowledgment from a turn after the move settles it and none from before does.
 */
export const noteCarriedStarterDebt = (db: OwnerDb, threadId: string, carryId: string, now: number): void => {
  if (owesStarter(db, threadId)) return;
  if (noteStarterInput(db, threadId, `carried:${carryId}`, now)) markStarterConsumed(db, `carried:${carryId}`, null);
};

/** What an acknowledgment is credited with: inputs consumed at or before `cut`, the named ids, and what `attempt` admitted. */
export type StarterCredit = { cut: number | null; ids: readonly string[]; attempt?: number };

/** Inputs that never reach the agent (dropped or superseded before delivery) are owed by nobody. */
const LIVE = "COALESCE(c.state, '') NOT IN ('dropped', 'superseded')";
const INPUTS = "agent_starter_inputs s LEFT JOIN agent_commands c ON c.command_id = s.input_id";

/**
 * The prefix of the thread's starter inputs a credit covers: the highest sequence number s such that every live
 * input above the acknowledged frontier and up to s is credited. An input the credit doesn't cover holds the
 * frontier below it even when a later one is covered.
 */
const starterFrontier = (db: OwnerDbReader, threadId: string, credit: StarterCredit): number => {
  const open = db.one<{ seq: number | null }>(
    `SELECT MIN(s.seq) AS seq FROM ${INPUTS}
      WHERE s.thread_id = ? AND ${LIVE}
        AND s.seq > COALESCE((SELECT starter_ack FROM agent_threads WHERE thread_id = s.thread_id), 0)
        AND NOT COALESCE(
          (s.consumed_mark IS NOT NULL AND s.consumed_mark <= ?)
          OR s.input_id IN (SELECT value FROM json_each(?))
          OR (? IS NOT NULL AND s.consumed_attempt IS NOT NULL AND s.consumed_attempt = ?),
          0
        )`,
    threadId,
    credit.cut ?? -1,
    JSON.stringify(credit.ids),
    credit.attempt ?? null,
    credit.attempt ?? null,
  )?.seq;
  if (open !== null && open !== undefined) return open - 1;
  return db.one<{ seq: number | null }>("SELECT MAX(seq) AS seq FROM agent_starter_inputs WHERE thread_id = ?", threadId)?.seq ?? 0;
};

/** Raises the thread's acknowledged frontier to what `credit` covers; idempotent and order-free. */
export const ackStarter = (db: OwnerDb, threadId: string, credit: StarterCredit): void => {
  const frontier = starterFrontier(db, threadId, credit);
  if (frontier <= 0) return;
  db.run("UPDATE agent_threads SET starter_ack = MAX(COALESCE(starter_ack, 0), ?) WHERE thread_id = ?", frontier, threadId);
};

/** Settles every input noted so far (a stop: everything the starter sent before it). */
export const ackNotedStarter = (db: OwnerDb, threadId: string): void => {
  const last = db.one<{ seq: number | null }>("SELECT MAX(seq) AS seq FROM agent_starter_inputs WHERE thread_id = ?", threadId)?.seq ?? 0;
  if (last <= 0) return;
  db.run("UPDATE agent_threads SET starter_ack = MAX(COALESCE(starter_ack, 0), ?) WHERE thread_id = ?", last, threadId);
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

/** A reply sent from turn `turnId`: what that turn started having read, plus the inputs it says it had admitted. */
export const turnCredit = (db: OwnerDbReader, threadId: string, turnId: string, admitted: readonly string[]): StarterCredit => {
  const turn = db.one<{ starter_cut: number | null; client_msg_id: string | null }>(
    "SELECT starter_cut, client_msg_id FROM agent_turns WHERE turn_id = ? AND thread_id = ?",
    turnId,
    threadId,
  );
  return { cut: turn?.starter_cut ?? null, ids: [...admitted, ...(turn?.client_msg_id ? [turn.client_msg_id] : [])] };
};

/**
 * A reply whose sender names no turn (a computer's agent, or an older executor): only what its attempt had read
 * when the attempt's first turn started, plus any ids it names. Conservative: it may leave owed an input the agent did
 * answer, never the reverse.
 */
export const attemptStartCredit = (db: OwnerDbReader, threadId: string, attempt: number, admitted: readonly string[]): StarterCredit => ({
  cut:
    db.one<{ cut: number | null }>(
      "SELECT MIN(starter_cut) AS cut FROM agent_turns WHERE thread_id = ? AND attempt_generation = ?",
      threadId,
      attempt,
    )?.cut ?? null,
  ids: admitted,
});

/**
 * A whole attempt that has ended (its report, its stop, or the computer it ran on saying it settled up): what its
 * last turn started having read, the inputs that started its turns, and the inputs it admitted while running.
 * Anything that reached the thread after that, or reached a later attempt, is not covered.
 */
export const attemptCredit = (db: OwnerDbReader, threadId: string, attempt: number): StarterCredit => ({
  cut:
    db.one<{ cut: number | null }>(
      "SELECT MAX(starter_cut) AS cut FROM agent_turns WHERE thread_id = ? AND attempt_generation = ?",
      threadId,
      attempt,
    )?.cut ?? null,
  ids: db
    .all<{ id: string }>(
      "SELECT client_msg_id AS id FROM agent_turns WHERE thread_id = ? AND attempt_generation = ? AND client_msg_id IS NOT NULL",
      threadId,
      attempt,
    )
    .map((row) => row.id),
  attempt,
});

export const STARTER_CUT_MIGRATION = {
  id: "agent-threads.31-starter-cut",
  statements: [
    "ALTER TABLE agent_threads ADD COLUMN starter_clock INTEGER",
    "ALTER TABLE agent_starter_inputs ADD COLUMN consumed_mark INTEGER",
    "ALTER TABLE agent_starter_inputs ADD COLUMN consumed_attempt INTEGER",
    "ALTER TABLE agent_turns ADD COLUMN starter_cut INTEGER",
    // Inputs that had reached their agent before the cut existed count as read by every turn from now on.
    `UPDATE agent_starter_inputs SET consumed_mark = 0
      WHERE input_id LIKE 'carried:%'
         OR EXISTS (SELECT 1 FROM agent_commands c WHERE c.command_id = agent_starter_inputs.input_id AND c.state = 'delivered')
         OR EXISTS (SELECT 1 FROM agent_turns t WHERE t.client_msg_id = agent_starter_inputs.input_id)`,
    "UPDATE agent_turns SET starter_cut = 0",
  ],
};

/** The starter input ids a computer's run result names as answered by its own ledger (bounded, strings only). */
export const starterAnsweredIn = (resultJson: string | null | undefined): string[] => {
  if (!resultJson) return [];
  try {
    const ids = (JSON.parse(resultJson) as { starterAnswered?: unknown } | null)?.starterAnswered;
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string" && id.length > 0 && id.length <= 256).slice(-200) : [];
  } catch {
    return [];
  }
};
