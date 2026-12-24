import { DurableObject } from "cloudflare:workers";
import { billingControl } from "../billing-control.js";
import { postAlert } from "../owner-enforcement.js";

const MINUTE_MS = 60_000;

const WINDOW_MS = 10 * MINUTE_MS;
const ALERT_MIN_FAILURES = 6;
/**
 * A model is unavailable only when requests from more than one account find no provider. One account's
 * requests being refused (something in what that client sends) while everyone else is served is not an
 * outage, and the fallback already answers them.
 */
const ALERT_MIN_ACCOUNTS = 2;
/** An account counts toward ALERT_MIN_ACCOUNTS only with this many failures in the window, so one
 * account's run of refusals plus a single slow reply from someone else isn't "two accounts". */
const ALERT_MIN_FAILURES_PER_ACCOUNT = 3;
const ALERT_MIN_SPAN_MS = 3 * MINUTE_MS;
const REALERT_INTERVAL_MS = 60 * MINUTE_MS;
const RECOVERY_QUIET_MS = 15 * MINUTE_MS;
const KEEP_MS = 2 * 60 * MINUTE_MS;
const DELIVERY_RETRY_MS = [1, 2, 5, 10, 20, 30, 60].map((minutes) => minutes * MINUTE_MS);

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS failures (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    provider TEXT NOT NULL,
    upstream_status INTEGER,
    injected INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS failures_at ON failures(at)`,
  `ALTER TABLE failures ADD COLUMN reason TEXT`,
  `ALTER TABLE failures ADD COLUMN served_by TEXT`,
  `ALTER TABLE failures ADD COLUMN owner TEXT`,
  `ALTER TABLE failures ADD COLUMN detail TEXT`,
  `CREATE TABLE IF NOT EXISTS alert_state (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    model TEXT NOT NULL,
    first_alerted_at INTEGER NOT NULL,
    last_alerted_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS host_stalls (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    host TEXT NOT NULL,
    kind TEXT NOT NULL,
    owner TEXT,
    injected INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS host_stalls_at ON host_stalls(at)`,
  `CREATE TABLE IF NOT EXISTS host_answers (
    at INTEGER NOT NULL,
    host TEXT NOT NULL,
    count INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS host_answers_at ON host_answers(at)`,
  `CREATE TABLE IF NOT EXISTS host_skips (
    host TEXT PRIMARY KEY,
    since INTEGER NOT NULL,
    until INTEGER NOT NULL,
    hold_ms INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    subject TEXT NOT NULL,
    text TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    due_at INTEGER NOT NULL
  )`,
];

/** `skipped`: the host was flagged as stalling and never called, so the fallback answered at once. */
export type RouteFailureReason = "refused" | "failed" | "slow" | "skipped";

/**
 * A host of a model stalled a request: `no_headers` = it never took the request on (no response in
 * the header wait), `silent` = it took it and then sent nothing for the whole reasoning wait.
 */
export type HostStallKind = "no_headers" | "silent";

export type HostStall = {
  model: string;
  /** Set for stalls a test account injected: they move only that account's requests. */
  scope?: string | null;
  /** The gateway's upstream label, e.g. `meta:meta/muse-ember-1.1`. */
  host: string;
  kind: HostStallKind;
  owner?: string | null;
  injected: boolean;
  at: number;
};

/** Hosts every gateway instance starts the model's requests behind, each until a time. */
/** `share`: the host's stalls as a share of the calls it took in the stall window (0-1). */
export type HostStallStatus = { skip: Array<{ host: string; until: number; share?: number }> };

/**
 * Two stalls of one host within STALL_WINDOW_MS, if they are also at least STALL_SHARE_TO_SKIP of the
 * calls it took in that window (stalls + replies that started), mark it as stalling: requests start
 * on the model's other host for HOLD_BASE_MS after the latest stall. The share keeps rare one-off
 * stalls of a busy, healthy host from moving traffic (2026-12-13: Vertex stalled 2 calls of ~170 and
 * was held, with Meta held too, so every Muse Ember 1.1 call went to Ember 1.0 for minutes). A host skipped again within REPEAT_WITHIN_MS of its
 * last hold ending is held twice as long (up to HOLD_MAX_MS), so a long outage costs a few probing
 * requests per hour rather than one every few minutes. One stall alone never moves traffic: a
 * healthy reply can think silently for ~50 s now and then.
 */
const STALL_WINDOW_MS = 5 * MINUTE_MS;
const STALLS_TO_SKIP = 2;
const STALL_SHARE_TO_SKIP = 0.2;
const HOLD_BASE_MS = 5 * MINUTE_MS;
const HOLD_MAX_MS = 30 * MINUTE_MS;
const REPEAT_WITHIN_MS = 30 * MINUTE_MS;
const STALL_KEEP_MS = 60 * MINUTE_MS;

export type RouteUnavailable = {
  model: string;
  displayName: string;
  provider: string;
  upstreamStatus: number | null;
  reason?: RouteFailureReason;
  /** The provider's error text for a refusal, trimmed (code: message). */
  detail?: string | null;
  /** Owner id of the request; stored only as a short hash, to count distinct accounts. */
  owner?: string | null;
  servedBy?: string | null;
  injected: boolean;
  at: number;
};

const ownerKey = async (owner: string | null | undefined): Promise<string | null> => {
  if (!owner) return null;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`route-health:${owner}`));
  return [...new Uint8Array(digest).slice(0, 8)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
};

type AlertRow = { model: string; first_alerted_at: number; last_alerted_at: number };

const iso = (at: number): string => new Date(at).toISOString();

export class ManagedRouteHealth extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      for (const statement of SCHEMA) {
        try {
          this.ctx.storage.sql.exec(statement);
        } catch (error) {
          if (!/duplicate column/iu.test(error instanceof Error ? error.message : "")) throw error;
        }
      }
    });
  }

  async recordUnavailable(event: RouteUnavailable): Promise<{ alerted: boolean }> {
    const sql = this.ctx.storage.sql;
    const at = Number.isFinite(event.at) ? event.at : Date.now();
    const owner = await ownerKey(event.owner);
    sql.exec("DELETE FROM failures WHERE at < ?", at - KEEP_MS);
    sql.exec(
      "INSERT INTO failures (at, provider, upstream_status, injected, reason, served_by, owner, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      at,
      event.provider.slice(0, 64),
      event.upstreamStatus,
      event.injected ? 1 : 0,
      event.reason ?? null,
      event.servedBy?.slice(0, 96) ?? null,
      owner,
      event.detail?.slice(0, 240) ?? null,
    );
    const window = sql
      .exec<{
        count: number;
        first_at: number | null;
        injected: number | null;
        covered: number | null;
        accounts: number;
        unknown_accounts: number | null;
      }>(
        "SELECT COUNT(*) AS count, MIN(at) AS first_at, SUM(injected) AS injected, SUM(served_by IS NOT NULL) AS covered, COUNT(DISTINCT owner) AS accounts, SUM(owner IS NULL) AS unknown_accounts FROM failures WHERE at >= ?",
        at - WINDOW_MS,
      )
      .one();
    const span = window.first_at === null ? 0 : at - window.first_at;
    // Rows from before owners were recorded form one group of their own.
    const accounts = sql
      .exec<{ accounts: number }>(
        "SELECT COUNT(*) AS accounts FROM (SELECT owner FROM failures WHERE at >= ? GROUP BY owner HAVING COUNT(*) >= ?)",
        at - WINDOW_MS,
        ALERT_MIN_FAILURES_PER_ACCOUNT,
      )
      .one().accounts;
    const affected = window.accounts + ((window.unknown_accounts ?? 0) > 0 ? 1 : 0);
    const sustained =
      window.count >= ALERT_MIN_FAILURES && span >= ALERT_MIN_SPAN_MS && accounts >= ALERT_MIN_ACCOUNTS;
    const state = sql.exec<AlertRow>("SELECT model, first_alerted_at, last_alerted_at FROM alert_state").toArray()[0];
    await this.armAlarm(at + RECOVERY_QUIET_MS);
    if (!sustained) return { alerted: false };
    if (state && at - state.last_alerted_at < REALERT_INTERVAL_MS) return { alerted: false };
    const statuses = sql
      .exec<{ upstream_status: number | null; provider: string; reason: string | null; detail: string | null; count: number }>(
        "SELECT upstream_status, provider, reason, detail, COUNT(*) AS count FROM failures WHERE at >= ? GROUP BY upstream_status, provider, reason, detail ORDER BY count DESC LIMIT 8",
        at - WINDOW_MS,
      )
      .toArray()
      .map(
        (row) =>
          `${row.count}× ${row.provider} ${
            row.upstream_status ??
            (row.reason === "slow"
              ? "too slow (no reply data in time)"
              : row.reason === "skipped"
                ? "skipped while stalling (fallback answered at once)"
                : "no connection or broken reply")
          }${row.detail ? ` (${row.detail})` : ""}`,
      )
      .join(", ");
    const fallbacks = sql
      .exec<{ served_by: string; count: number }>(
        "SELECT served_by, COUNT(*) AS count FROM failures WHERE at >= ? AND served_by IS NOT NULL GROUP BY served_by ORDER BY count DESC",
        at - WINDOW_MS,
      )
      .toArray()
      .map((row) => `${row.count}× ${row.served_by}`)
      .join(", ");
    const covered = window.covered ?? 0;
    const errored = window.count - covered;
    sql.exec(
      `INSERT INTO alert_state (singleton, model, first_alerted_at, last_alerted_at) VALUES (1, ?, ?, ?)
       ON CONFLICT(singleton) DO UPDATE SET last_alerted_at = excluded.last_alerted_at`,
      event.displayName,
      at,
      at,
    );
    const still = state !== undefined;
    const injected = window.injected ?? 0;
    console.error(
      JSON.stringify({
        event: "managed_route_alert",
        state: still ? "still_unavailable" : "unavailable",
        model: event.model,
        failures: window.count,
        accounts,
        spanMs: span,
        injected,
        servedByFallback: covered,
      }),
    );
    await this.notify({
      kind: "managed_route_unavailable",
      subject: still
        ? `${event.displayName} is still unavailable on Stella`
        : `${event.displayName} is unavailable on Stella`,
      text: [
        `${window.count} requests from ${affected} accounts (${accounts} with ${ALERT_MIN_FAILURES_PER_ACCOUNT} or more) for ${event.displayName} (${event.model}) found no provider of it that would serve them in the last ${Math.round(WINDOW_MS / MINUTE_MS)} minutes, over ${Math.round(span / MINUTE_MS)} minutes${still ? `; the first alert was at ${iso(state.first_alerted_at)}` : ""}.`,
        [
          ...(covered > 0
            ? [`${covered} were answered by a fallback model instead (${fallbacks}), charged at ${event.displayName}'s price; the user saw no error.`]
            : []),
          ...(errored > 0
            ? [`${errored} ended with an error notice ("Stella couldn't answer just now", or the model named when the user picked it) and were not charged.`]
            : []),
        ].join(" "),
        `What the providers answered: ${statuses}.`,
        ...(injected > 0 ? [`${injected} of these were injected by a test account's upstream fault switches.`] : []),
        `Look closer: node scripts/worker-logs.mjs --worker <model gateway worker> --search "managed_route_unavailable". Fix by adding or reordering hosts in MANAGED_MODEL_OPENROUTER_ROUTING / MANAGED_MODEL_FALLBACKS (packages/model-catalog/model.ts). Another mail follows once no request has failed for ${Math.round(RECOVERY_QUIET_MS / MINUTE_MS)} minutes.`,
      ].join("\n\n"),
    });
    return { alerted: true };
  }

  private recordHostAnswers(answers: Readonly<Record<string, number>> | undefined, at: number): void {
    if (!answers) return;
    const sql = this.ctx.storage.sql;
    sql.exec("DELETE FROM host_answers WHERE at < ?", at - STALL_KEEP_MS);
    for (const [host, count] of Object.entries(answers)) {
      if (Number.isFinite(count) && count > 0) {
        sql.exec("INSERT INTO host_answers (at, host, count) VALUES (?, ?, ?)", at, host.slice(0, 160), Math.round(count));
      }
    }
  }

  async recordHostStall(event: HostStall, answers?: Readonly<Record<string, number>>): Promise<HostStallStatus> {
    const sql = this.ctx.storage.sql;
    const at = Number.isFinite(event.at) ? event.at : Date.now();
    const host = event.host.slice(0, 160);
    this.recordHostAnswers(answers, at);
    sql.exec("DELETE FROM host_stalls WHERE at < ?", at - STALL_KEEP_MS);
    sql.exec(
      "INSERT INTO host_stalls (at, host, kind, owner, injected) VALUES (?, ?, ?, ?, ?)",
      at,
      host,
      event.kind,
      await ownerKey(event.owner),
      event.injected ? 1 : 0,
    );
    const recent = sql
      .exec<{ count: number }>("SELECT COUNT(*) AS count FROM host_stalls WHERE host = ? AND at >= ?", host, at - STALL_WINDOW_MS)
      .one().count;
    const answered = sql
      .exec<{ total: number | null }>("SELECT SUM(count) AS total FROM host_answers WHERE host = ? AND at >= ?", host, at - STALL_WINDOW_MS)
      .one().total ?? 0;
    if (recent < STALLS_TO_SKIP || recent < STALL_SHARE_TO_SKIP * (recent + answered)) {
      if (recent >= STALLS_TO_SKIP) {
        console.log(JSON.stringify({ event: "managed_host_stall_tolerated", model: event.model, host, stalls: recent, answered }));
      }
    } else {
      const previous = sql
        .exec<{ since: number; until: number; hold_ms: number }>("SELECT since, until, hold_ms FROM host_skips WHERE host = ?", host)
        .toArray()[0];
      const holding = previous !== undefined && previous.until > at;
      const holdMs = holding
        ? previous.hold_ms
        : previous !== undefined && at - previous.until < REPEAT_WITHIN_MS
          ? Math.min(previous.hold_ms * 2, HOLD_MAX_MS)
          : HOLD_BASE_MS;
      const until = Math.max(holding ? previous.until : 0, at + holdMs);
      sql.exec(
        `INSERT INTO host_skips (host, since, until, hold_ms) VALUES (?, ?, ?, ?)
         ON CONFLICT(host) DO UPDATE SET since = excluded.since, until = excluded.until, hold_ms = excluded.hold_ms`,
        host,
        holding ? previous.since : at,
        until,
        holdMs,
      );
      if (!holding) {
        console.warn(
          JSON.stringify({
            event: "managed_host_stalling",
            model: event.model,
            host,
            kind: event.kind,
            stalls: recent,
            answered,
            holdMs,
            until: iso(until),
            injected: event.injected,
          }),
        );
      }
    }
    return this.hostStallStatus(at);
  }

  async hostStallStatus(now: number = Date.now(), answers?: Readonly<Record<string, number>>): Promise<HostStallStatus> {
    this.recordHostAnswers(answers, now);
    const sql = this.ctx.storage.sql;
    return {
      skip: sql
        .exec<{ host: string; until: number }>("SELECT host, until FROM host_skips WHERE until > ?", now)
        .toArray()
        .map((row) => {
          const stalls = sql
            .exec<{ count: number }>("SELECT COUNT(*) AS count FROM host_stalls WHERE host = ? AND at >= ?", row.host, now - STALL_WINDOW_MS)
            .one().count;
          const answered =
            sql
              .exec<{ total: number | null }>("SELECT SUM(count) AS total FROM host_answers WHERE host = ? AND at >= ?", row.host, now - STALL_WINDOW_MS)
              .one().total ?? 0;
          return { host: row.host, until: row.until, ...(stalls > 0 ? { share: stalls / (stalls + answered) } : {}) };
        }),
    };
  }

  override async alarm(): Promise<void> {
    const now = Date.now();
    await this.closeIfQuiet(now);
    await this.flushOutbox(now);
  }

  private async closeIfQuiet(now: number): Promise<void> {
    const sql = this.ctx.storage.sql;
    const state = sql.exec<AlertRow>("SELECT model, first_alerted_at, last_alerted_at FROM alert_state").toArray()[0];
    if (!state) return;
    const last = sql.exec<{ last_at: number | null }>("SELECT MAX(at) AS last_at FROM failures").one().last_at ?? 0;
    if (now - last < RECOVERY_QUIET_MS) {
      await this.armAlarm(last + RECOVERY_QUIET_MS);
      return;
    }
    sql.exec("DELETE FROM alert_state");
    console.info(JSON.stringify({ event: "managed_route_quiet", model: state.model, lastFailureAt: last }));
    await this.notify({
      kind: "managed_route_quiet",
      subject: `${state.model}: no failed requests on Stella for ${Math.round(RECOVERY_QUIET_MS / MINUTE_MS)} minutes`,
      text: [
        `No request for ${state.model} has failed for want of a provider since ${iso(last)} (first alert ${iso(state.first_alerted_at)}).`,
        `That isn't proof it serves again: it may just have had no traffic. Served requests log host="…" on the gateway's charge line (search "resolved=<model id>").`,
      ].join("\n\n"),
    });
  }

  private async armAlarm(due: number): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > due || current < Date.now()) await this.ctx.storage.setAlarm(due);
  }

  private async notify(alert: { kind: string; subject: string; text: string }): Promise<void> {
    const now = Date.now();
    this.ctx.storage.sql.exec(
      "INSERT INTO outbox (kind, subject, text, attempts, due_at) VALUES (?, ?, ?, 0, ?)",
      alert.kind,
      alert.subject,
      alert.text,
      now,
    );
    await postAlert(this.env, `${alert.subject}\n\n${alert.text}`);
    await this.flushOutbox(now);
  }

  private async flushOutbox(now: number): Promise<void> {
    const sql = this.ctx.storage.sql;
    // Keep dev route events and webhooks, but drop outage and recovery mail, including retries.
    if (this.env.STELLA_TEST_ACCOUNTS === "1") {
      sql.exec("DELETE FROM outbox");
      return;
    }
    const due = sql
      .exec<{ id: number; kind: string; subject: string; text: string; attempts: number }>(
        "SELECT id, kind, subject, text, attempts FROM outbox WHERE due_at <= ? ORDER BY id",
        now,
      )
      .toArray();
    for (const row of due) {
      let sent = false;
      let reason = "";
      try {
        const result = await billingControl(this.env).operatorAlert({
          kind: row.kind,
          subject: row.subject,
          text: row.text,
        });
        sent = true;
        if (!result.sent) console.error(`[model-gateway] operator alert not mailed: no alerts inbox kind=${row.kind}`);
      } catch (error) {
        reason = error instanceof Error ? error.message : "unknown";
      }
      if (sent) {
        sql.exec("DELETE FROM outbox WHERE id = ?", row.id);
        continue;
      }
      const wait = DELIVERY_RETRY_MS[row.attempts];
      if (wait === undefined) {
        sql.exec("DELETE FROM outbox WHERE id = ?", row.id);
        console.error(
          JSON.stringify({ event: "managed_route_alert_undelivered", kind: row.kind, subject: row.subject, attempts: row.attempts + 1, reason }),
        );
        continue;
      }
      sql.exec("UPDATE outbox SET attempts = attempts + 1, due_at = ? WHERE id = ?", now + wait, row.id);
      console.warn(
        JSON.stringify({ event: "managed_route_alert_retry", kind: row.kind, attempt: row.attempts + 1, retryInMs: wait, reason }),
      );
    }
    const next = sql.exec<{ due_at: number | null }>("SELECT MIN(due_at) AS due_at FROM outbox").one().due_at;
    if (next !== null) await this.armAlarm(next);
  }
}

/**
 * Each gateway instance keeps the shared stall status per model and refreshes it in the background
 * (never on a request's path), so a healthy request reads it without waiting. A stall this instance
 * reports refreshes it at once.
 */
const STALL_VIEW_FRESH_MS = 15_000;
const STALL_VIEW_RETRY_MS = 5_000;
type StallView = { skip: Map<string, number>; shares: Map<string, number>; fetchedAt: number; refreshStartedAt: number };
const stallViews = new Map<string, StallView>();

const stallViewFor = (model: string): StallView => {
  let view = stallViews.get(model);
  if (!view) {
    view = { skip: new Map(), shares: new Map(), fetchedAt: Number.NEGATIVE_INFINITY, refreshStartedAt: Number.NEGATIVE_INFINITY };
    stallViews.set(model, view);
  }
  return view;
};

const applyStallStatus = (model: string, status: HostStallStatus): void => {
  const view = stallViewFor(model);
  view.skip = new Map(status.skip.map((entry) => [entry.host, entry.until]));
  view.shares = new Map(status.skip.flatMap((entry) => (entry.share !== undefined ? [[entry.host, entry.share] as const] : [])));
  view.fetchedAt = Date.now();
};

const stallKey = (model: string, scope: string | null | undefined): string => (scope ? `${model}\n${scope}` : model);

/**
 * Replies that started, per stall key and host, counted in this instance since it last told the
 * shared status; sent along with the next status refresh or stall report (no extra calls).
 */
const pendingAnswers = new Map<string, Map<string, number>>();

const takeAnswers = (key: string): Record<string, number> | undefined => {
  const hosts = pendingAnswers.get(key);
  if (!hosts || hosts.size === 0) return undefined;
  pendingAnswers.delete(key);
  return Object.fromEntries(hosts);
};

/** A host of the model started a reply (its first data arrived). */
export const countHostAnswer = (model: string, scope: string | null, host: string): void => {
  const key = stallKey(model, scope);
  let hosts = pendingAnswers.get(key);
  if (!hosts) {
    hosts = new Map();
    pendingAnswers.set(key, hosts);
  }
  hosts.set(host, (hosts.get(host) ?? 0) + 1);
};

const routeHealthFor = (env: Pick<Env, "MANAGED_ROUTE_HEALTH">, name: string) =>
  env.MANAGED_ROUTE_HEALTH.get(env.MANAGED_ROUTE_HEALTH.idFromName(name));

export const stallingHosts = (
  env: Pick<Env, "MANAGED_ROUTE_HEALTH">,
  waitUntil: (work: Promise<unknown>) => void,
  model: string,
  scope: string | null,
  now: number,
): ReadonlyMap<string, number> => {
  const key = stallKey(model, scope);
  const view = stallViewFor(key);
  if (now - view.fetchedAt >= STALL_VIEW_FRESH_MS && now - view.refreshStartedAt >= STALL_VIEW_RETRY_MS) {
    view.refreshStartedAt = now;
    waitUntil(
      routeHealthFor(env, key)
        .hostStallStatus(Date.now(), takeAnswers(key))
        .then((status) => applyStallStatus(key, status))
        .catch((error: unknown) => {
          console.error(`[model-gateway] host stall status failed model=${model}: ${error instanceof Error ? error.message : "unknown"}`);
        }),
    );
  }
  return view.skip;
};

/** A stalling host's latest known stall share (see HostStallStatus); read after `stallingHosts`. */
export const stallShares = (model: string, scope: string | null): ReadonlyMap<string, number> =>
  stallViewFor(stallKey(model, scope)).shares;

export const reportHostStall = (
  env: Pick<Env, "MANAGED_ROUTE_HEALTH">,
  waitUntil: (work: Promise<unknown>) => void,
  event: HostStall,
): void => {
  console.warn(JSON.stringify({ event: "managed_host_stall", model: event.model, host: event.host, kind: event.kind, injected: event.injected }));
  const key = stallKey(event.model, event.scope);
  waitUntil(
    routeHealthFor(env, key)
      .recordHostStall(event, takeAnswers(key))
      .then((status) => applyStallStatus(key, status))
      .catch((error: unknown) => {
        console.error(`[model-gateway] host stall report failed model=${event.model}: ${error instanceof Error ? error.message : "unknown"}`);
      }),
  );
};

export const reportRouteUnavailable = (
  env: Pick<Env, "MANAGED_ROUTE_HEALTH">,
  waitUntil: (work: Promise<unknown>) => void,
  event: RouteUnavailable,
): void => {
  waitUntil(
    env.MANAGED_ROUTE_HEALTH.get(env.MANAGED_ROUTE_HEALTH.idFromName(event.model))
      .recordUnavailable(event)
      .catch((error: unknown) => {
        console.error(
          `[model-gateway] route health report failed model=${event.model}: ${error instanceof Error ? error.message : "unknown"}`,
        );
      }),
  );
};
