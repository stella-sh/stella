import { history, sessions } from "@cloudflare/playwright";
import { GatewayError } from "./errors.js";

type HoldResult = { ok: true } | { ok: false; message: string };

export type BrowserBilling = {
  browserHold(input: { ownerId: string; run: string }): Promise<HoldResult>;
  browserSettle(input: {
    ownerId: string;
    run: string;
    seq: number;
    seconds: number;
    basis: "actual" | "estimated";
    final: boolean;
    outcome?: "succeeded" | "aborted";
  }): Promise<HoldResult>;
  browserRelease(input: { ownerId: string; run: string }): Promise<void>;
};

type BrowserWorker = { fetch: typeof fetch };

type MeterRow = {
  run: string;
  owner_id: string;
  session_id: string;
  acquired_at: number;
  settled_through: number;
  last_used_at: number;
  seq: number;
  closed_at: number | null;
  closed_basis: "actual" | "estimated" | null;
  /** The interval sent under `seq` and not yet acknowledged; a retry resends exactly it. */
  pending_through: number | null;
  pending_basis: "actual" | "estimated" | null;
  pending_final: number | null;
  pending_outcome: "succeeded" | "aborted" | null;
};

type Interval = {
  through: number;
  basis: "actual" | "estimated";
  final: boolean;
  outcome: "succeeded" | "aborted";
};

const PENDING_COLUMNS = [
  ["closed_basis", "TEXT"],
  ["pending_through", "INTEGER"],
  ["pending_basis", "TEXT"],
  ["pending_final", "INTEGER"],
  ["pending_outcome", "TEXT"],
] as const;

type IntentRow = { run: string; owner_id: string; created_at: number };

const SETTLE_EVERY_MS = 5 * 60_000;
const EXPIRY_GRACE_MS = 30_000;
const INTENT_RECHECK_MS = 60_000;
const USED_WRITE_THROTTLE_MS = 10_000;
const RETRY_BACKOFF_MS = [1_000, 5_000, 15_000, 30_000, 60_000] as const;

export class BrowserSessionMeter {
  private pending: { run: string; ownerId: string } | null = null;
  private owner: string | undefined;
  private migrated = false;
  private lastUsedSessionId: string | undefined;
  private lastUsedWriteAt = 0;
  private retryAttempt = 0;

  constructor(
    private readonly sql: SqlStorage,
    private readonly billing: BrowserBilling | undefined,
    private readonly endpoint: BrowserWorker,
    private readonly keepAliveMs: number,
    private readonly wake: () => Promise<void>,
    private readonly now: () => number = Date.now,
  ) {
    this.table();
  }

  private table(): void {
    if (this.migrated) return;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS browser_meter (
      run TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      acquired_at INTEGER NOT NULL,
      settled_through INTEGER NOT NULL,
      last_used_at INTEGER NOT NULL,
      seq INTEGER NOT NULL DEFAULT 0,
      closed_at INTEGER
    )`);
    // A hold asked of the owner but not yet tied to a browser session. It is written, with a wakeup, before the hold
    // is asked for and kept until the session is metered or the owner acknowledges cancelling the hold.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS browser_meter_intent (
      run TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )`);
    const columns = new Set(
      this.sql
        .exec<{ name: string }>("SELECT name FROM pragma_table_info('browser_meter')")
        .toArray()
        .map((column) => column.name),
    );
    for (const [name, type] of PENDING_COLUMNS) {
      if (!columns.has(name)) this.sql.exec(`ALTER TABLE browser_meter ADD COLUMN ${name} ${type}`);
    }
    this.migrated = true;
  }

  forOwner(ownerId: string): void {
    this.owner = ownerId;
  }

  resetSchemaCache(): void {
    this.migrated = false;
    this.lastUsedSessionId = undefined;
    this.lastUsedWriteAt = 0;
  }

  async admit(): Promise<void> {
    if (!this.billing || !this.owner) return;
    const run = crypto.randomUUID();
    this.table();
    this.sql.exec(
      "INSERT INTO browser_meter_intent (run, owner_id, created_at) VALUES (?, ?, ?)",
      run,
      this.owner,
      this.now(),
    );
    this.pending = { run, ownerId: this.owner };
    await this.wake();
    const held = await this.billing.browserHold({ ownerId: this.owner, run });
    if (!held.ok) throw new GatewayError("budget_exhausted", 402, held.message);
  }

  acquired(sessionId: string): void {
    if (!this.pending) return;
    this.table();
    const at = this.now();
    this.sql.exec(
      `INSERT OR IGNORE INTO browser_meter (run, owner_id, session_id, acquired_at, settled_through, last_used_at, seq)
       VALUES (?, ?, ?, ?, ?, ?, 0)`,
      this.pending.run,
      this.pending.ownerId,
      sessionId,
      at,
      at,
      at,
    );
    this.sql.exec("DELETE FROM browser_meter_intent WHERE run = ?", this.pending.run);
    this.pending = null;
  }

  // Cancels a hold that no session was metered under. The owner refuses any later hold under the same run, so a reply
  // that was lost or a hold that lands late cannot revive it.
  async releasePending(): Promise<void> {
    const pending = this.pending;
    this.pending = null;
    if (pending) await this.cancelIntent({ run: pending.run, owner_id: pending.ownerId });
  }

  private async cancelIntent(intent: Pick<IntentRow, "run" | "owner_id">): Promise<void> {
    if (!this.billing) return;
    try {
      await this.billing.browserRelease({ ownerId: intent.owner_id, run: intent.run });
      this.sql.exec("DELETE FROM browser_meter_intent WHERE run = ?", intent.run);
    } catch (error) {
      console.error(
        JSON.stringify({
          service: "browser-gateway",
          event: "browser_hold_cancel_failed",
          message: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  }

  private intents(): IntentRow[] {
    this.table();
    return this.sql.exec<IntentRow>("SELECT run, owner_id, created_at FROM browser_meter_intent").toArray();
  }

  used(sessionId: string | undefined): void {
    if (!sessionId) return;
    const at = this.now();
    if (
      sessionId === this.lastUsedSessionId &&
      at - this.lastUsedWriteAt < USED_WRITE_THROTTLE_MS
    ) {
      return;
    }
    this.table();
    this.sql.exec(
      "UPDATE browser_meter SET last_used_at = ? WHERE session_id = ? AND closed_at IS NULL",
      at,
      sessionId,
    );
    this.lastUsedSessionId = sessionId;
    this.lastUsedWriteAt = at;
  }

  closed(sessionId: string): void {
    this.table();
    const at = this.now();
    this.sql.exec(
      "UPDATE browser_meter SET closed_at = ?, closed_basis = 'actual', last_used_at = ? WHERE session_id = ? AND closed_at IS NULL",
      at,
      at,
      sessionId,
    );
    if (this.lastUsedSessionId === sessionId) {
      this.lastUsedSessionId = undefined;
      this.lastUsedWriteAt = 0;
    }
  }

  /**
   * Reconciles a session that was already absent when close was attempted: uses Cloudflare's
   * actual session endTime from history when available, or a bounded estimated end time
   * (`min(now, last_used_at + keepAliveMs)`) instead of stamping late wake time as "actual".
   */
  async closedAbsent(sessionId: string): Promise<void> {
    this.table();
    const openRows = this.rows().filter(
      (row) => row.session_id === sessionId && row.closed_at === null,
    );
    if (openRows.length === 0) return;
    const now = this.now();
    const closedByCloudflare = new Map(
      (await history(this.endpoint).catch(() => [])).map((session) => [
        session.sessionId,
        session.endTime,
      ]),
    );
    const providerEnd = closedByCloudflare.get(sessionId);
    for (const row of openRows) {
      const endAt =
        providerEnd !== undefined
          ? Math.min(now, Math.max(row.settled_through, providerEnd))
          : Math.min(
              now,
              Math.max(row.settled_through, row.last_used_at + this.keepAliveMs),
            );
      const basis: "actual" | "estimated" =
        providerEnd !== undefined ? "actual" : "estimated";
      this.sql.exec(
        "UPDATE browser_meter SET closed_at = ?, closed_basis = ? WHERE run = ? AND closed_at IS NULL",
        endAt,
        basis,
        row.run,
      );
    }
    if (this.lastUsedSessionId === sessionId) {
      this.lastUsedSessionId = undefined;
      this.lastUsedWriteAt = 0;
    }
  }

  /** Settle already-closed rows inline so normal turn closes don't need an extra DO alarm wakeup. */
  async flushClosed(): Promise<void> {
    if (!this.billing) return;
    for (const row of this.rows()) {
      if (row.closed_at !== null) {
        await this.settle(
          row,
          row.closed_at,
          row.closed_basis ?? "actual",
          true,
        );
      }
    }
  }

  nextDue(): number | null {
    const rows = this.rows();
    const intents = this.intents();
    if (rows.length === 0 && intents.length === 0) return null;
    const now = this.now();
    const retryDelay =
      RETRY_BACKOFF_MS[Math.min(this.retryAttempt, RETRY_BACKOFF_MS.length - 1)]!;
    return Math.max(
      now + retryDelay,
      Math.min(
        ...rows.map((row) =>
          row.closed_at !== null
            ? now
            : Math.min(row.settled_through + SETTLE_EVERY_MS, row.last_used_at + this.keepAliveMs + EXPIRY_GRACE_MS),
        ),
        ...intents.map((intent) => intent.created_at + INTENT_RECHECK_MS),
      ),
    );
  }

  async tick(closeForBudget: (sessionId: string) => Promise<void>): Promise<void> {
    if (!this.billing) {
      this.table();
      this.sql.exec("DELETE FROM browser_meter");
      this.sql.exec("DELETE FROM browser_meter_intent");
      return;
    }
    // Admission runs inside one exclusive request, so an intent that is not this instance's acquisition in progress
    // was left by a request that a reset or a failed cancel cut short.
    for (const intent of this.intents()) {
      if (intent.run !== this.pending?.run) await this.cancelIntent(intent);
    }
    let closedByCloudflare: Map<string, number> | undefined;
    let live: Set<string> | undefined;
    for (const row of this.rows()) {
      const now = this.now();
      if (row.closed_at !== null) {
        await this.settle(
          row,
          row.closed_at,
          row.closed_basis ?? "actual",
          true,
        );
        continue;
      }
      if (now >= row.last_used_at + this.keepAliveMs + EXPIRY_GRACE_MS) {
        live ??= new Set((await sessions(this.endpoint).catch(() => [])).map((session) => session.sessionId));
        if (!live.has(row.session_id)) {
          closedByCloudflare ??= new Map(
            (await history(this.endpoint).catch(() => [])).map((session) => [session.sessionId, session.endTime]),
          );
          const endedAt = closedByCloudflare.get(row.session_id);
          await this.settle(
            row,
            endedAt ?? row.last_used_at + this.keepAliveMs,
            endedAt === undefined ? "estimated" : "actual",
            true,
          );
          continue;
        }
      }
      if (now - row.settled_through < SETTLE_EVERY_MS) continue;
      const result = await this.settle(row, now, "actual", false);
      if (result && !result.ok) {
        await closeForBudget(row.session_id).catch(() => undefined);
        this.closed(row.session_id);
        const current = this.rows().find((candidate) => candidate.run === row.run);
        if (current) await this.settle(current, current.closed_at ?? this.now(), "actual", true, "aborted");
      }
    }
  }

  private rows(): MeterRow[] {
    this.table();
    return this.sql.exec<MeterRow>("SELECT * FROM browser_meter").toArray();
  }

  /**
   * Bills a row's time through `until` under its current sequence. The interval is stored before it is sent and
   * resent unchanged until the owner acknowledges it; only then does the row advance to its end. Time past an
   * interval still owed goes under the next sequence.
   */
  private async settle(
    row: MeterRow,
    until: number,
    basis: "actual" | "estimated",
    final: boolean,
    outcome: "succeeded" | "aborted" = "succeeded",
  ): Promise<HoldResult | null> {
    let current = row;
    if (current.pending_through !== null) {
      const owed: Interval = {
        through: current.pending_through,
        basis: current.pending_basis ?? "estimated",
        final: current.pending_final === 1,
        outcome: current.pending_outcome ?? "succeeded",
      };
      const result = await this.send(current, owed);
      if (!result || owed.final || !final) return result;
      const advanced = this.rows().find((candidate) => candidate.run === row.run);
      if (!advanced) return result;
      current = advanced;
    }
    const interval: Interval = { through: Math.max(current.settled_through, until), basis, final, outcome };
    this.sql.exec(
      `UPDATE browser_meter SET pending_through = ?, pending_basis = ?, pending_final = ?, pending_outcome = ?
       WHERE run = ? AND seq = ?`,
      interval.through,
      interval.basis,
      interval.final ? 1 : 0,
      interval.outcome,
      current.run,
      current.seq,
    );
    return await this.send(current, interval);
  }

  private async send(row: MeterRow, interval: Interval): Promise<HoldResult | null> {
    const seconds = (interval.through - row.settled_through) / 1000;
    try {
      const result = await this.billing!.browserSettle({
        ownerId: row.owner_id,
        run: row.run,
        seq: row.seq,
        seconds,
        basis: interval.basis,
        final: interval.final,
        outcome: interval.outcome,
      });
      if (interval.final) {
        this.sql.exec("DELETE FROM browser_meter WHERE run = ? AND seq = ?", row.run, row.seq);
      } else {
        this.sql.exec(
          `UPDATE browser_meter SET settled_through = ?, seq = seq + 1, pending_through = NULL, pending_basis = NULL,
             pending_final = NULL, pending_outcome = NULL
           WHERE run = ? AND seq = ?`,
          interval.through,
          row.run,
          row.seq,
        );
      }
      this.retryAttempt = 0;
      console.log(
        JSON.stringify({
          service: "browser-gateway",
          event: "browser_meter_settled",
          seq: row.seq,
          seconds: Math.round(seconds),
          basis: interval.basis,
          final: interval.final,
          outcome: interval.outcome,
          held: result.ok,
        }),
      );
      return result;
    } catch (error) {
      this.retryAttempt = Math.min(this.retryAttempt + 1, RETRY_BACKOFF_MS.length - 1);
      console.error(
        JSON.stringify({
          service: "browser-gateway",
          event: "browser_meter_settle_failed",
          seq: row.seq,
          message: error instanceof Error ? error.message : String(error),
        }),
      );
      return null;
    }
  }
}
