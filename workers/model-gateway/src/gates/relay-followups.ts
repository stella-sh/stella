import type { LedgerSettleArgs } from "../ledger-store.js";

const SECOND_MS = 1_000;
const DAY_MS = 24 * 60 * 60 * SECOND_MS;
const RETRY_DELAYS_MS = [5_000, 30_000, 120_000, 600_000, 3_600_000] as const;
/** A tier hold the gateway still can't settle after this is gone from every window anyway. */
const GIVE_UP_AFTER_MS = DAY_MS;
/** How long a tier reserve may stay unanswered before its hold is canceled on the gate's own. */
export const TIER_RESERVE_LEASE_MS = 2 * 60 * SECOND_MS;
/** Request bodies above this don't fit a SQLite row; such a repair settles without its replay copy. */
const MAX_REPAIR_RESULT_BYTES = 1_500_000;

export type LedgerSettlementPayload = Omit<LedgerSettleArgs, "requestId" | "attempt">;

/**
 * Work a relay owes after it has lost its answer: a tier hold to cancel or
 * settle, or a request settlement to record. Each item names exactly one hold
 * or attempt, so running it twice changes nothing.
 */
export type RelayFollowup =
  | { kind: "tier_cancel"; audience: string; holdId: string }
  | { kind: "tier_held"; audience: string; holdId: string }
  | { kind: "tier_settle"; audience: string; holdId: string; actualMicroCents: number }
  | {
      kind: "ledger_settle";
      scope: "owner";
      generation: string;
      jti: string;
      requestId: string;
      attempt: string;
      settlement: LedgerSettlementPayload;
      resultDropped?: boolean;
    }
  | {
      kind: "ledger_settle";
      scope: "capability";
      jti: string;
      requestId: string;
      attempt: string;
      settlement: LedgerSettlementPayload;
      resultDropped?: boolean;
    };

export type LedgerFollowup = Extract<RelayFollowup, { kind: "ledger_settle" }>;

type FollowupRow = {
  id: string;
  work: string;
  due_at: number | null;
  created_at: number;
  tries: number;
};

export const RELAY_FOLLOWUP_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS relay_followups (
    id TEXT PRIMARY KEY,
    work TEXT NOT NULL,
    due_at INTEGER,
    created_at INTEGER NOT NULL,
    tries INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS relay_followups_due ON relay_followups(due_at)`,
];

export const tierFollowupId = (holdId: string): string => `tier:${holdId}`;

export const ledgerFollowupId = (work: LedgerFollowup): string =>
  JSON.stringify([
    "ledger",
    work.scope,
    work.scope === "owner" ? work.generation : null,
    work.jti,
    work.requestId,
    work.attempt,
  ]);

/** Keeps a repair storable: an oversized replay copy is dropped and the repair says so. */
export const storableLedgerFollowup = (work: LedgerFollowup): LedgerFollowup => {
  const body = work.settlement.result?.body;
  if (body === undefined || new TextEncoder().encode(body).byteLength <= MAX_REPAIR_RESULT_BYTES) {
    return work;
  }
  const { result: _dropped, ...settlement } = work.settlement;
  return { ...work, settlement, resultDropped: true };
};

const retryDelay = (tries: number): number =>
  RETRY_DELAYS_MS[Math.min(tries, RETRY_DELAYS_MS.length) - 1] ??
  RETRY_DELAYS_MS[RETRY_DELAYS_MS.length - 1];

export class RelayFollowups {
  constructor(private readonly storage: DurableObjectStorage) {
    for (const statement of RELAY_FOLLOWUP_SCHEMA) storage.sql.exec(statement);
  }

  /** Records work; `dueAt` null parks it until its owner resolves it. Settles replace cancels, never the reverse. */
  put(id: string, work: RelayFollowup, dueAt: number | null, now: number): void {
    this.storage.sql.exec(
      `INSERT INTO relay_followups (id, work, due_at, created_at, tries) VALUES (?, ?, ?, ?, 0)
       ON CONFLICT(id) DO UPDATE SET work = excluded.work, due_at = excluded.due_at
       WHERE json_extract(relay_followups.work, '$.kind') NOT IN ('tier_settle', 'ledger_settle')
          OR json_extract(excluded.work, '$.kind') IN ('tier_settle', 'ledger_settle')`,
      id,
      JSON.stringify(work),
      dueAt,
      now,
    );
  }

  get(id: string): RelayFollowup | null {
    const row = this.storage.sql
      .exec<FollowupRow>("SELECT * FROM relay_followups WHERE id = ?", id)
      .toArray()[0];
    return row ? (JSON.parse(row.work) as RelayFollowup) : null;
  }

  done(id: string): void {
    this.storage.sql.exec("DELETE FROM relay_followups WHERE id = ?", id);
  }

  due(now: number, limit: number): Array<{ id: string; work: RelayFollowup; tries: number; createdAt: number }> {
    return this.storage.sql
      .exec<FollowupRow>(
        "SELECT * FROM relay_followups WHERE due_at IS NOT NULL AND due_at <= ? ORDER BY due_at LIMIT ?",
        now,
        limit,
      )
      .toArray()
      .map((row) => ({
        id: row.id,
        work: JSON.parse(row.work) as RelayFollowup,
        tries: row.tries,
        createdAt: row.created_at,
      }));
  }

  /** Retries later, or gives up once the work no longer matters. Returns whether it was dropped. */
  defer(entry: { id: string; tries: number; createdAt: number }, now: number): boolean {
    const tries = entry.tries + 1;
    if (now - entry.createdAt >= GIVE_UP_AFTER_MS) {
      this.done(entry.id);
      return true;
    }
    this.storage.sql.exec(
      "UPDATE relay_followups SET tries = ?, due_at = ? WHERE id = ?",
      tries,
      now + retryDelay(tries),
      entry.id,
    );
    return false;
  }

  /** Parked tier holds outlive every budget window after a day; their records go then. */
  expireParked(now: number): void {
    this.storage.sql.exec(
      "DELETE FROM relay_followups WHERE due_at IS NULL AND created_at <= ?",
      now - GIVE_UP_AFTER_MS,
    );
  }

  nextAt(now: number): number | null {
    const due = this.storage.sql
      .exec<{ at: number | null }>("SELECT MIN(due_at) AS at FROM relay_followups WHERE due_at IS NOT NULL")
      .one().at;
    const parked = this.storage.sql
      .exec<{ at: number | null }>("SELECT MIN(created_at) AS at FROM relay_followups WHERE due_at IS NULL")
      .one().at;
    const candidates = [due, parked === null ? null : parked + GIVE_UP_AFTER_MS].filter(
      (at): at is number => at !== null,
    );
    return candidates.length > 0 ? Math.max(now + 250, Math.min(...candidates)) : null;
  }
}
