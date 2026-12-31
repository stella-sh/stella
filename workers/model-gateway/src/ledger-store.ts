import {
  GATEWAY_MAX_RESULT_CACHE_BYTES,
  GATEWAY_RESULT_CACHE_TTL_MS,
  GATEWAY_UPSTREAM_MAX_DURATION_MS,
} from "@stella/contracts/gateway/api";
import {
  GATEWAY_BUDGET_UNLIMITED,
  type GatewayCapabilityCloseRequest,
  type GatewayCapabilityCloseResult,
} from "@stella/contracts/gateway/capability";
import type { GatewayUsageEvent } from "@stella/contracts/gateway/usage";

export const RESERVATION_LEASE_MS = GATEWAY_UPSTREAM_MAX_DURATION_MS + 60_000;
export const LEDGER_SWEEP_BUCKET_MS = 30_000;
const USAGE_OUTBOX_MIN_DELAY_MS = 3_000;

export const bucketSweepAt = (
  at: number,
  now: number,
  bucketMs = LEDGER_SWEEP_BUCKET_MS,
): number => {
  const floored = Math.max(now + bucketMs, at);
  return Math.ceil(floored / bucketMs) * bucketMs;
};

export type LedgerReserveArgs = {
  jti: string;
  budgetMicroCents: number;
  maxRequests?: number;
  expiresAt: number;
  requestId: string;
  estimatedMicroCents: number;
  minimumMicroCents?: number;
  usableMicroCents?: number;
  /**
   * The object instance that will run the call, when the call runs in the object holding this ledger (the
   * owner gate). A reservation still open under another instance is dead: that instance was reset (memory,
   * deploy) and nothing runs the call any more, so a retry of it starts again rather than waiting for it.
   */
  instance?: string;
};

export type LedgerReserveResult =
  | {
      kind: "reserved";
      attempt: string;
      attemptNumber: number;
      heldMicroCents: number;
      remainingMicroCents: number | null;
    }
  | { kind: "replay"; status: number; body: string }
  /** `live`: the call is running in this instance now, so its reply will come (or a cancel ends it). */
  | { kind: "in_flight"; live?: true }
  | {
      kind: "budget_exhausted";
      remainingMicroCents: number;
      requiredMicroCents?: number;
      othersHeldMicroCents?: number;
    }
  | { kind: "request_limit"; maxRequests: number }
  | { kind: "closed" };

export type LedgerSettleArgs = {
  requestId: string;
  attempt: string;
  chargedMicroCents: number;
  refundRequest: boolean;
  result?: { status: number; body: string };
  usage?: GatewayUsageEvent;
};

export type LedgerSettleResult = {
  ok: boolean;
  duplicate?: boolean;
  spentMicroCents: number;
  reservedMicroCents: number;
  cached: boolean;
};

export type LedgerSnapshot = {
  budgetMicroCents: number;
  spentMicroCents: number;
  reservedMicroCents: number;
  requests: number;
  maxRequests: number | null;
  closed: boolean;
  expiresAt: number;
} | null;

type LedgerRow = {
  jti: string;
  budget: number;
  spent: number;
  reserved: number;
  requests: number;
  max_requests: number | null;
  closed: number;
  expires_at: number;
};

type ResultRow = {
  request_id: string;
  attempt: string | null;
  attempts: number;
  status: number;
  body: string | null;
  bytes: number;
  reserved: number;
  created_at: number;
  instance: string | null;
};

const CONCURRENT_HOLDS_PER_CAPABILITY = 4;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS ledger (
    jti TEXT PRIMARY KEY,
    budget INTEGER NOT NULL,
    spent INTEGER NOT NULL DEFAULT 0,
    reserved INTEGER NOT NULL DEFAULT 0,
    requests INTEGER NOT NULL DEFAULT 0,
    max_requests INTEGER,
    closed INTEGER NOT NULL DEFAULT 0,
    expires_at INTEGER NOT NULL
  )`,
  `DROP INDEX IF EXISTS ledger_expiry`,
  `CREATE TABLE IF NOT EXISTS results (
    jti TEXT NOT NULL,
    request_id TEXT NOT NULL,
    attempt TEXT,
    status INTEGER NOT NULL,
    body TEXT,
    bytes INTEGER NOT NULL DEFAULT 0,
    reserved INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (jti, request_id)
  )`,
  `CREATE TABLE IF NOT EXISTS usage_outbox (
    id TEXT PRIMARY KEY,
    event TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    next_at INTEGER NOT NULL,
    tries INTEGER NOT NULL DEFAULT 0
  )`,
  `DROP INDEX IF EXISTS usage_outbox_due`,
];

const SETTLED_UNREPLAYABLE = -1;
const CHARGED_UNREPLAYABLE = -2;

export type OutboxEntry = { id: string; event: GatewayUsageEvent; tries: number; createdAt: number };

export const usageOutboxId = (event: GatewayUsageEvent): string =>
  JSON.stringify([event.capabilityId, event.requestId, event.attempt ?? 1]);

const clampMicroCents = (value: number): number =>
  Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;

// A Durable Object's input gate makes each method atomic only while it stays synchronous SQL.
export class LedgerStore {
  constructor(private readonly storage: DurableObjectStorage) {
    for (const statement of SCHEMA) this.storage.sql.exec(statement);
    const columns = new Set(
      this.storage.sql
        .exec<{ name: string }>("SELECT name FROM pragma_table_info('results')")
        .toArray()
        .map((column) => column.name),
    );
    if (!columns.has("attempt")) {
      this.storage.sql.exec("ALTER TABLE results ADD COLUMN attempt TEXT");
    }
    if (!columns.has("jti")) {
      this.storage.sql.exec("ALTER TABLE results ADD COLUMN jti TEXT");
    }
    if (!columns.has("attempts")) {
      this.storage.sql.exec("ALTER TABLE results ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0");
    }
    if (!columns.has("instance")) {
      this.storage.sql.exec("ALTER TABLE results ADD COLUMN instance TEXT");
    }
    const ledgerColumns = new Set(
      this.storage.sql
        .exec<{ name: string }>("SELECT name FROM pragma_table_info('ledger')")
        .toArray()
        .map((column) => column.name),
    );
    if (!ledgerColumns.has("closed")) {
      this.storage.sql.exec("ALTER TABLE ledger ADD COLUMN closed INTEGER NOT NULL DEFAULT 0");
    }
  }

  private ledgerRow(jti: string): LedgerRow | null {
    return (
      this.storage.sql
        .exec<LedgerRow>("SELECT * FROM ledger WHERE jti = ?", jti)
        .toArray()[0] ?? null
    );
  }

  closeSync(args: GatewayCapabilityCloseRequest): GatewayCapabilityCloseResult {
    const row = this.ledgerRow(args.jti);
    if (!row) {
      this.storage.sql.exec(
        "INSERT INTO ledger (jti, budget, spent, reserved, requests, max_requests, closed, expires_at) VALUES (?, ?, 0, 0, 0, NULL, 1, ?)",
        args.jti,
        Math.round(args.budgetMicroCents),
        Math.round(args.expiresAt),
      );
      return { spentMicroCents: 0, reservedMicroCents: 0 };
    }
    this.storage.sql.exec("UPDATE ledger SET closed = 1 WHERE jti = ?", args.jti);
    return { spentMicroCents: row.spent, reservedMicroCents: row.reserved };
  }

  snapshot(jti: string): LedgerSnapshot {
    const row = this.ledgerRow(jti);
    if (!row || row.expires_at <= Date.now() - GATEWAY_RESULT_CACHE_TTL_MS) return null;
    return {
      budgetMicroCents: row.budget,
      spentMicroCents: row.spent,
      reservedMicroCents: row.reserved,
      requests: row.requests,
      maxRequests: row.max_requests,
      closed: row.closed === 1,
      expiresAt: row.expires_at,
    };
  }

  replay(jti: string, requestId: string): { status: number; body: string } | null {
    const ledger = this.ledgerRow(jti);
    if (!ledger || ledger.expires_at <= Date.now() - GATEWAY_RESULT_CACHE_TTL_MS) return null;
    const row = this.storage.sql
      .exec<ResultRow>(
        "SELECT * FROM results WHERE jti = ? AND request_id = ? AND status > 0",
        jti,
        requestId,
      )
      .toArray()[0];
    return row && row.body !== null
      ? { status: row.status, body: row.body }
      : null;
  }

  reserveSync(args: LedgerReserveArgs): LedgerReserveResult {
    const now = Date.now();
    const estimate = clampMicroCents(args.estimatedMicroCents);
    const floor = Math.min(estimate, clampMicroCents(args.minimumMicroCents ?? estimate));
    let row = this.ledgerRow(args.jti);
    if (!row) {
      this.storage.sql.exec(
        "INSERT INTO ledger (jti, budget, spent, reserved, requests, max_requests, expires_at) VALUES (?, ?, 0, 0, 0, ?, ?)",
        args.jti,
        Math.round(args.budgetMicroCents),
        args.maxRequests === undefined ? null : Math.floor(args.maxRequests),
        Math.round(args.expiresAt),
      );
      row = this.ledgerRow(args.jti);
      if (!row) throw new Error("ledger row vanished after insert");
    } else if (Math.round(args.expiresAt) > row.expires_at + 60_000) {
      this.storage.sql.exec("UPDATE ledger SET expires_at = ? WHERE jti = ?", Math.round(args.expiresAt), args.jti);
    }

    const existing = this.storage.sql
      .exec<ResultRow>(
        "SELECT * FROM results WHERE jti = ? AND request_id = ?",
        args.jti,
        args.requestId,
      )
      .toArray()[0];
    let replacingLapsed = false;
    if (existing) {
      if (existing.status > 0 && existing.body !== null) {
        return { kind: "replay", status: existing.status, body: existing.body };
      }
      if (existing.status === CHARGED_UNREPLAYABLE) {
        return {
          kind: "replay",
          status: 410,
          body: JSON.stringify({ error: { message: "The original reply was not saved. Stella did not run this request again." } }),
        };
      }
      const runsHere = args.instance === undefined || existing.instance === args.instance;
      if (existing.status === 0 && now - existing.created_at <= RESERVATION_LEASE_MS && runsHere) {
        return args.instance === undefined ? { kind: "in_flight" } : { kind: "in_flight", live: true };
      }
    }
    if (row.closed === 1) return { kind: "closed" };
    if (existing?.status === 0) {
      this.storage.sql.exec(
        "UPDATE ledger SET reserved = MAX(0, reserved - ?) WHERE jti = ?",
        existing.reserved,
        args.jti,
      );
      row = this.ledgerRow(args.jti) ?? row;
      replacingLapsed = true;
    }

    if (
      !replacingLapsed &&
      row.max_requests !== null &&
      row.requests >= row.max_requests
    ) {
      return { kind: "request_limit", maxRequests: row.max_requests };
    }
    const unlimited = row.budget === GATEWAY_BUDGET_UNLIMITED || row.budget < 0;
    const remaining = unlimited
      ? null
      : Math.max(0, row.budget - row.spent - row.reserved);
    const usable = Math.max(floor, Math.min(estimate, clampMicroCents(args.usableMicroCents ?? floor)));
    const share = Math.max(floor, Math.floor(row.budget / CONCURRENT_HOLDS_PER_CAPABILITY));
    const alone = row.reserved === 0;
    const held =
      remaining === null
        ? estimate
        : Math.min(
            estimate,
            remaining,
            Math.max(share, alone ? usable : 0, remaining - (CONCURRENT_HOLDS_PER_CAPABILITY - 1) * usable),
          );
    if (remaining !== null && (held < floor || (estimate > 0 && held <= 0))) {
      return {
        kind: "budget_exhausted",
        remainingMicroCents: remaining,
        requiredMicroCents: floor,
        othersHeldMicroCents: Math.max(0, row.reserved),
      };
    }

    const attempt = crypto.randomUUID();
    const attemptNumber = Math.max(0, existing?.attempts ?? 0) + 1;
    this.storage.sql.exec(
      `INSERT INTO results (jti, request_id, attempt, attempts, status, body, bytes, reserved, created_at, instance)
       VALUES (?, ?, ?, ?, 0, NULL, 0, ?, ?, ?)
       ON CONFLICT(jti, request_id) DO UPDATE SET attempt = excluded.attempt, attempts = excluded.attempts,
         status = 0, body = NULL, bytes = 0, reserved = excluded.reserved, created_at = excluded.created_at,
         instance = excluded.instance`,
      args.jti,
      args.requestId,
      attempt,
      attemptNumber,
      held,
      now,
      args.instance ?? null,
    );
    this.storage.sql.exec(
      "UPDATE ledger SET reserved = reserved + ?, requests = requests + ? WHERE jti = ?",
      held,
      replacingLapsed ? 0 : 1,
      args.jti,
    );
    return {
      kind: "reserved",
      attempt,
      attemptNumber,
      heldMicroCents: held,
      remainingMicroCents: remaining === null ? null : Math.max(0, remaining - held),
    };
  }

  settleSync(args: LedgerSettleArgs & { jti: string }): LedgerSettleResult {
    const row = this.ledgerRow(args.jti);
    if (args.usage) {
      // An attempt replaced by a retry of the same request (its instance was reset, so the retry started
      // again) still records what the provider cost us, but charges the user nothing: the retry is charged.
      const superseded =
        row !== null &&
        this.storage.sql
          .exec<{ attempt: string | null }>(
            "SELECT attempt FROM results WHERE jti = ? AND request_id = ?",
            args.jti,
            args.requestId,
          )
          .toArray()
          .some((result) => result.attempt !== (args.attempt ?? null));
      this.enqueueUsageSync(superseded ? { ...args.usage, chargedMicroCents: 0 } : args.usage);
    }
    const pending = this.storage.sql
      .exec<ResultRow>(
        "SELECT * FROM results WHERE jti = ? AND request_id = ? AND attempt IS ? AND status = 0",
        args.jti,
        args.requestId,
        args.attempt ?? null,
      )
      .toArray()[0];
    if (!row || !pending) {
      const settled = row
        ? this.storage.sql
            .exec<ResultRow>(
              "SELECT * FROM results WHERE jti = ? AND request_id = ? AND attempt IS ? AND status <> 0",
              args.jti,
              args.requestId,
              args.attempt ?? null,
            )
            .toArray()[0]
        : undefined;
      if (row && settled) {
        return {
          ok: true,
          duplicate: true,
          spentMicroCents: row.spent,
          reservedMicroCents: row.reserved,
          cached: settled.status > 0 && settled.body !== null,
        };
      }
      return {
        ok: false,
        spentMicroCents: row?.spent ?? 0,
        reservedMicroCents: row?.reserved ?? 0,
        cached: false,
      };
    }
    const charged = clampMicroCents(args.chargedMicroCents);
    this.storage.sql.exec(
      "UPDATE ledger SET reserved = MAX(0, reserved - ?), spent = spent + ?, requests = MAX(0, requests - ?) WHERE jti = ?",
      pending.reserved,
      charged,
      args.refundRequest ? 1 : 0,
      args.jti,
    );
    let cached = false;
    const result = args.result;
    if (result && result.status > 0) {
      const bytes = new TextEncoder().encode(result.body).byteLength;
      if (bytes <= GATEWAY_MAX_RESULT_CACHE_BYTES) {
        this.storage.sql.exec(
          "UPDATE results SET status = ?, body = ?, bytes = ?, reserved = 0 WHERE jti = ? AND request_id = ?",
          result.status,
          result.body,
          bytes,
          args.jti,
          args.requestId,
        );
        cached = true;
      }
    }
    if (!cached) {
      this.storage.sql.exec(
        "UPDATE results SET status = ?, body = NULL, bytes = 0, reserved = 0 WHERE jti = ? AND request_id = ?",
        charged > 0 || args.usage?.outcome === "succeeded" || result ? CHARGED_UNREPLAYABLE : SETTLED_UNREPLAYABLE,
        args.jti,
        args.requestId,
      );
    }
    const updated = this.ledgerRow(args.jti);
    return {
      ok: true,
      spentMicroCents: updated?.spent ?? 0,
      reservedMicroCents: updated?.reserved ?? 0,
      cached,
    };
  }

  enqueueUsageSync(event: GatewayUsageEvent): void {
    const now = Date.now();
    this.storage.sql.exec(
      "INSERT OR IGNORE INTO usage_outbox (id, event, created_at, next_at, tries) VALUES (?, ?, ?, ?, 0)",
      usageOutboxId(event),
      JSON.stringify(event),
      now,
      now,
    );
  }

  dueUsage(now: number, limit: number): OutboxEntry[] {
    return this.storage.sql
      .exec<{ id: string; event: string; tries: number; created_at: number }>(
        "SELECT id, event, tries, created_at FROM usage_outbox WHERE next_at <= ? ORDER BY next_at LIMIT ?",
        now,
        limit,
      )
      .toArray()
      .map((row) => ({
        id: row.id,
        event: JSON.parse(row.event) as GatewayUsageEvent,
        tries: row.tries,
        createdAt: row.created_at,
      }));
  }

  hasPendingUsage(): boolean {
    return this.storage.sql
      .exec<{ count: number }>("SELECT COUNT(*) AS count FROM usage_outbox")
      .one().count > 0;
  }

  deliveredUsage(ids: readonly string[]): void {
    for (const id of ids) this.storage.sql.exec("DELETE FROM usage_outbox WHERE id = ?", id);
  }

  deferUsage(id: string, tries: number, nextAt: number): void {
    this.storage.sql.exec(
      "UPDATE usage_outbox SET tries = ?, next_at = ? WHERE id = ?",
      tries,
      nextAt,
      id,
    );
  }

  nextAlarmAt(now = Date.now()): number | null {
    const ledger = this.storage.sql
      .exec<{ at: number | null }>(
        "SELECT MIN(expires_at) + ? AS at FROM ledger",
        GATEWAY_RESULT_CACHE_TTL_MS,
      )
      .one().at;
    const outbox = this.storage.sql
      .exec<{ at: number | null }>("SELECT MIN(next_at) AS at FROM usage_outbox")
      .one().at;
    const candidates = [
      ledger === null ? null : bucketSweepAt(ledger, now, LEDGER_SWEEP_BUCKET_MS),
      outbox === null ? null : Math.max(now + USAGE_OUTBOX_MIN_DELAY_MS, outbox),
    ].filter((at): at is number => at !== null);
    return candidates.length > 0 ? Math.min(...candidates) : null;
  }

  async armAlarm(): Promise<void> {
    const at = this.nextAlarmAt();
    if (at === null) return;
    const current = await this.storage.getAlarm();
    if (current === null || at < current) await this.storage.setAlarm(at);
  }

  // Cloudflare clears the fired alarm before alarm() runs.
  async rearmAfterAlarm(): Promise<void> {
    const at = this.nextAlarmAt();
    if (at !== null) await this.storage.setAlarm(at);
  }

  expireSync(): void {
    const cutoff = Date.now() - GATEWAY_RESULT_CACHE_TTL_MS;
    this.storage.sql.exec(
      "DELETE FROM results WHERE jti IN (SELECT jti FROM ledger WHERE expires_at <= ?)",
      cutoff,
    );
    this.storage.sql.exec("DELETE FROM ledger WHERE expires_at <= ?", cutoff);
  }
}
