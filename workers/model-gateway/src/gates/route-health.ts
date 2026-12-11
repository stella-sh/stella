import { DurableObject } from "cloudflare:workers";
import { billingControl } from "../billing-control.js";
import { postAlert } from "../owner-enforcement.js";

const MINUTE_MS = 60_000;

/** Failures looked at together when deciding that a model is down rather than briefly busy. */
const WINDOW_MS = 10 * MINUTE_MS;
/** At least this many requests that found no provider within the window… */
const ALERT_MIN_FAILURES = 6;
/** …spread over at least this long (one turn's own retries span under a minute). */
const ALERT_MIN_SPAN_MS = 3 * MINUTE_MS;
/** While it stays down, another alert at most this often. */
const REALERT_INTERVAL_MS = 60 * MINUTE_MS;
/** No failure for this long after an alert closes the incident with a "no failures since" notice. */
const RECOVERY_QUIET_MS = 15 * MINUTE_MS;
const KEEP_MS = 2 * 60 * MINUTE_MS;
/** A notice whose mail failed is sent again after these waits, then given up (and logged). */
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
  // Added later: why the model failed, and the fallback model that answered instead (null: the user saw an error).
  `ALTER TABLE failures ADD COLUMN reason TEXT`,
  `ALTER TABLE failures ADD COLUMN served_by TEXT`,
  `CREATE TABLE IF NOT EXISTS alert_state (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    model TEXT NOT NULL,
    first_alerted_at INTEGER NOT NULL,
    last_alerted_at INTEGER NOT NULL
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

/** Refused (429/5xx), failed (connection or reply broke), or slow (outwaited, or outrun by a fallback model). */
export type RouteFailureReason = "refused" | "failed" | "slow";

export type RouteUnavailable = {
  /** The upstream model id, e.g. `deepseek/deepseek-v4.1-flash`. */
  model: string;
  displayName: string;
  /** The last provider tried, e.g. `openrouter`. */
  provider: string;
  upstreamStatus: number | null;
  reason?: RouteFailureReason;
  /** The fallback model that answered the user instead; absent when the user got the error notice. */
  servedBy?: string | null;
  /** Caused by a test account's dev fault switches, not by the provider. */
  injected: boolean;
  at: number;
};

type AlertRow = { model: string; first_alerted_at: number; last_alerted_at: number };

const iso = (at: number): string => new Date(at).toISOString();

/**
 * One per managed model (named by its upstream id): counts the requests that no provider
 * could serve after the gateway's retries and fallbacks, and raises an operator alert when
 * that keeps happening for minutes, then a closing notice once failures stop. Served requests
 * never reach it, so it costs nothing while a model is healthy, and it can't tell a model that
 * serves again from one nobody is using: the closing notice says only that failures stopped.
 * Each notice waits in an outbox until its mail is sent, retried with backoff.
 */
export class ManagedRouteHealth extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      for (const statement of SCHEMA) {
        try {
          this.ctx.storage.sql.exec(statement);
        } catch (error) {
          // An added column that is already there.
          if (!/duplicate column/iu.test(error instanceof Error ? error.message : "")) throw error;
        }
      }
    });
  }

  async recordUnavailable(event: RouteUnavailable): Promise<{ alerted: boolean }> {
    const sql = this.ctx.storage.sql;
    const at = Number.isFinite(event.at) ? event.at : Date.now();
    sql.exec("DELETE FROM failures WHERE at < ?", at - KEEP_MS);
    sql.exec(
      "INSERT INTO failures (at, provider, upstream_status, injected, reason, served_by) VALUES (?, ?, ?, ?, ?, ?)",
      at,
      event.provider.slice(0, 64),
      event.upstreamStatus,
      event.injected ? 1 : 0,
      event.reason ?? null,
      event.servedBy?.slice(0, 96) ?? null,
    );
    const window = sql
      .exec<{ count: number; first_at: number | null; injected: number | null; covered: number | null }>(
        "SELECT COUNT(*) AS count, MIN(at) AS first_at, SUM(injected) AS injected, SUM(served_by IS NOT NULL) AS covered FROM failures WHERE at >= ?",
        at - WINDOW_MS,
      )
      .one();
    const span = window.first_at === null ? 0 : at - window.first_at;
    const sustained = window.count >= ALERT_MIN_FAILURES && span >= ALERT_MIN_SPAN_MS;
    const state = sql.exec<AlertRow>("SELECT model, first_alerted_at, last_alerted_at FROM alert_state").toArray()[0];
    await this.armAlarm(at + RECOVERY_QUIET_MS);
    if (!sustained) return { alerted: false };
    if (state && at - state.last_alerted_at < REALERT_INTERVAL_MS) return { alerted: false };
    const statuses = sql
      .exec<{ upstream_status: number | null; provider: string; reason: string | null; count: number }>(
        "SELECT upstream_status, provider, reason, COUNT(*) AS count FROM failures WHERE at >= ? GROUP BY upstream_status, provider, reason ORDER BY count DESC",
        at - WINDOW_MS,
      )
      .toArray()
      .map(
        (row) =>
          `${row.count}× ${row.provider} ${
            row.upstream_status ?? (row.reason === "slow" ? "too slow (no reply data in time)" : "no connection or broken reply")
          }`,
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
        `${window.count} requests for ${event.displayName} (${event.model}) found no provider of it that would serve them in the last ${Math.round(WINDOW_MS / MINUTE_MS)} minutes, over ${Math.round(span / MINUTE_MS)} minutes${still ? `; the first alert was at ${iso(state.first_alerted_at)}` : ""}.`,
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

  override async alarm(): Promise<void> {
    const now = Date.now();
    await this.closeIfQuiet(now);
    await this.flushOutbox(now);
  }

  /** After an alert, no failure for RECOVERY_QUIET_MS closes the incident (or re-arms the check). */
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
    // Keep the earlier alarm; whichever fires re-arms for what is still pending.
    if (current === null || current > due || current < Date.now()) await this.ctx.storage.setAlarm(due);
  }

  /** Queues a notice and tries to send it now; a failed send stays queued for the alarm to retry. */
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

/** Reports a request no provider could serve; never fails or delays the request it came from. */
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
