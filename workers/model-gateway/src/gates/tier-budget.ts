import { DurableObject } from "cloudflare:workers";

const MINUTE_MS = 60_000;
const HOUR_MINUTES = 60;
const DAY_MINUTES = 24 * HOUR_MINUTES;
const ALERT_INTERVAL_MS = 5 * MINUTE_MS;

export type TierBudgetWindow = "hourly" | "daily";

export type TierBudgetReserveResult =
  | { ok: true; minute: number }
  | {
      ok: false;
      refused: TierBudgetWindow;
      resetAt: number;
    }
  /** The hold was canceled before this reserve arrived; nothing was added. */
  | { ok: false; refused: "canceled" };

type HoldState = "held" | "settled" | "canceled";
type HoldRow = { minute: number; estimate: number; state: HoldState };

type SumRow = { total: number | null };
type OldestRow = { oldest: number | null };
type AlertRow = { last_at: number };

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS buckets (
    minute INTEGER PRIMARY KEY,
    reserved INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS holds (
    id TEXT PRIMARY KEY,
    minute INTEGER NOT NULL,
    estimate INTEGER NOT NULL,
    actual INTEGER,
    state TEXT NOT NULL CHECK (state IN ('held', 'settled', 'canceled'))
  )`,
  `CREATE INDEX IF NOT EXISTS holds_minute ON holds(minute)`,
  `CREATE TABLE IF NOT EXISTS alerts (
    window TEXT PRIMARY KEY,
    last_at INTEGER NOT NULL
  )`,
];

const clampMicroCents = (value: number): number =>
  Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;

const optionalString = (object: object, key: string): string | null => {
  const value = Reflect.get(object, key);
  return typeof value === "string" && value.trim() ? value.trim() : null;
};

export class TierBudget extends DurableObject<Env> {
  private readonly audience: string;
  private readonly alertWebhookUrl: string | null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.audience = ctx.id.name ?? ctx.id.toString();
    this.alertWebhookUrl = optionalString(env, "STELLA_ALERT_WEBHOOK_URL");
    void ctx.blockConcurrencyWhile(async () => {
      for (const statement of SCHEMA) this.ctx.storage.sql.exec(statement);
    });
  }

  /**
   * Adds a request's estimate to this minute. With `holdId` the hold is
   * recorded under that identity: a repeated reserve returns the first
   * answer, and one arriving after `cancel` adds nothing.
   */
  async reserve(args: {
    holdId?: string;
    estimateMicroCents: number;
    hourlyCeiling: number;
    dailyCeiling: number;
    now: number;
  }): Promise<TierBudgetReserveResult> {
    const minute = Math.floor(args.now / MINUTE_MS);
    const estimate = clampMicroCents(args.estimateMicroCents);
    this.prune(minute);
    const existing = args.holdId ? this.hold(args.holdId) : null;
    if (existing) {
      return existing.state === "canceled"
        ? { ok: false, refused: "canceled" }
        : { ok: true, minute: existing.minute };
    }

    const hourly = this.windowTotal(minute, HOUR_MINUTES);
    if (args.hourlyCeiling >= 0 && hourly + estimate > args.hourlyCeiling) {
      const resetAt = this.resetAt(minute, HOUR_MINUTES);
      this.reportTrip("hourly", args.now, resetAt);
      return { ok: false, refused: "hourly", resetAt };
    }

    const daily = this.windowTotal(minute, DAY_MINUTES);
    if (args.dailyCeiling >= 0 && daily + estimate > args.dailyCeiling) {
      const resetAt = this.resetAt(minute, DAY_MINUTES);
      this.reportTrip("daily", args.now, resetAt);
      return { ok: false, refused: "daily", resetAt };
    }

    this.ctx.storage.transactionSync(() => {
      this.addToBucket(minute, estimate);
      if (args.holdId) {
        this.ctx.storage.sql.exec(
          "INSERT INTO holds (id, minute, estimate, actual, state) VALUES (?, ?, ?, NULL, 'held')",
          args.holdId,
          minute,
          estimate,
        );
      }
    });
    return { ok: true, minute };
  }

  /**
   * Replaces a hold's estimate with what the request actually cost, once.
   * A hold canceled first (its owner lost the reserve's answer) adds the
   * actual cost back on its own. The legacy form without `holdId` adjusts a
   * minute directly.
   */
  async settle(
    args:
      | { holdId: string; actualMicroCents: number; now: number }
      | { holdId?: undefined; estimateMicroCents: number; actualMicroCents: number; minute: number },
  ): Promise<void> {
    const actual = clampMicroCents(args.actualMicroCents);
    if (args.holdId === undefined) {
      this.ctx.storage.sql.exec(
        "UPDATE buckets SET reserved = MAX(0, reserved - ? + ?) WHERE minute = ?",
        clampMicroCents(args.estimateMicroCents),
        actual,
        Math.floor(args.minute),
      );
      return;
    }
    const holdId = args.holdId;
    this.ctx.storage.transactionSync(() => {
      const hold = this.hold(holdId);
      if (!hold || hold.state === "settled") return;
      this.addToBucket(hold.minute, actual - (hold.state === "held" ? hold.estimate : 0));
      this.ctx.storage.sql.exec(
        "UPDATE holds SET state = 'settled', actual = ? WHERE id = ?",
        actual,
        holdId,
      );
    });
  }

  /**
   * Gives back a hold whose request never reached a provider. Canceling an
   * unknown hold records it canceled, so a reserve still in flight adds
   * nothing when it lands.
   */
  async cancel(args: { holdId: string; now: number }): Promise<void> {
    const minute = Math.floor(args.now / MINUTE_MS);
    this.ctx.storage.transactionSync(() => {
      const hold = this.hold(args.holdId);
      if (!hold) {
        this.ctx.storage.sql.exec(
          "INSERT INTO holds (id, minute, estimate, actual, state) VALUES (?, ?, 0, NULL, 'canceled')",
          args.holdId,
          minute,
        );
        return;
      }
      if (hold.state !== "held") return;
      this.addToBucket(hold.minute, -hold.estimate);
      this.ctx.storage.sql.exec(
        "UPDATE holds SET state = 'canceled' WHERE id = ?",
        args.holdId,
      );
    });
  }

  private hold(id: string): HoldRow | null {
    return (
      this.ctx.storage.sql
        .exec<HoldRow>("SELECT minute, estimate, state FROM holds WHERE id = ?", id)
        .toArray()[0] ?? null
    );
  }

  private addToBucket(minute: number, delta: number): void {
    if (delta === 0) return;
    this.ctx.storage.sql.exec(
      "INSERT INTO buckets (minute, reserved) VALUES (?, 0) ON CONFLICT(minute) DO NOTHING",
      minute,
    );
    this.ctx.storage.sql.exec(
      "UPDATE buckets SET reserved = MAX(0, reserved + ?) WHERE minute = ?",
      delta,
      minute,
    );
  }

  private prune(minute: number): void {
    const oldest = minute - DAY_MINUTES + 1;
    this.ctx.storage.sql.exec("DELETE FROM buckets WHERE minute < ?", oldest);
    this.ctx.storage.sql.exec("DELETE FROM holds WHERE minute < ?", oldest);
  }

  async snapshot(): Promise<Array<{ minute: number; microCents: number }>> {
    return this.ctx.storage.sql
      .exec<{ minute: number; reserved: number }>(
        "SELECT minute, reserved FROM buckets ORDER BY minute",
      )
      .toArray()
      .map((row) => ({ minute: row.minute, microCents: row.reserved }));
  }

  private windowTotal(minute: number, windowMinutes: number): number {
    return (
      this.ctx.storage.sql
        .exec<SumRow>(
          "SELECT SUM(reserved) AS total FROM buckets WHERE minute >= ? AND reserved > 0",
          minute - windowMinutes + 1,
        )
        .one().total ?? 0
    );
  }

  private resetAt(minute: number, windowMinutes: number): number {
    const oldest = this.ctx.storage.sql
      .exec<OldestRow>(
        "SELECT MIN(minute) AS oldest FROM buckets WHERE minute >= ? AND reserved > 0",
        minute - windowMinutes + 1,
      )
      .one().oldest;
    return ((oldest ?? minute) + windowMinutes) * MINUTE_MS;
  }

  private reportTrip(
    window: TierBudgetWindow,
    now: number,
    resetAt: number,
  ): void {
    console.error(
      `[model-gateway] breaker audience=${this.audience} window=${window}`,
    );
    if (!this.alertWebhookUrl) return;
    const last = this.ctx.storage.sql
      .exec<AlertRow>("SELECT last_at FROM alerts WHERE window = ?", window)
      .toArray()[0]?.last_at;
    if (last !== undefined && now - last < ALERT_INTERVAL_MS) return;
    this.ctx.storage.sql.exec(
      `INSERT INTO alerts (window, last_at) VALUES (?, ?)
       ON CONFLICT(window) DO UPDATE SET last_at = excluded.last_at`,
      window,
      now,
    );
    this.ctx.waitUntil(
      fetch(this.alertWebhookUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          text: JSON.stringify({
            source: "model-gateway",
            audience: this.audience,
            window,
            resetAt,
          }),
        }),
      }).catch((error: unknown) => {
        console.warn(
          `[model-gateway] breaker alert failed audience=${this.audience} window=${window}: ${error instanceof Error ? error.message : "unknown"}`,
        );
      }),
    );
  }
}
