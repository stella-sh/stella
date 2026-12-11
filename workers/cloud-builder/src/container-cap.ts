import { cloudAgentCaps } from "./selfhost/owner-mode.js";

const DEFAULT_IDLE_MS = 10 * 60_000;
/** How often a running container renews its lease; a lease left unrenewed past the idle window is settled as stale. */
export const CAP_RENEW_EVERY_MS = 60_000;

export class CloudAgentCapError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CloudAgentCapError";
  }
}

type CapEnv = { DB?: D1Database; SANDBOX_IDLE_TIMEOUT_MS?: string };

const monthOf = (ms: number): string => new Date(ms).toISOString().slice(0, 7);

const monthStart = (ms: number): number => {
  const date = new Date(ms);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
};

const nextMonthStart = (ms: number): number => {
  const date = new Date(ms);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
};

// Splits [startedAt, endedAt) at UTC month starts. Each piece's seconds are differences of the rounded running total,
// so the pieces add up to exactly the run's rounded seconds.
const secondsByMonth = (startedAt: number, endedAt: number): Array<{ month: string; seconds: number }> => {
  const elapsed = (at: number): number => Math.round((at - startedAt) / 1000);
  const pieces: Array<{ month: string; seconds: number }> = [];
  for (let from = startedAt; from < endedAt; ) {
    const to = Math.min(endedAt, nextMonthStart(from));
    const seconds = elapsed(to) - elapsed(from);
    if (seconds > 0) pieces.push({ month: monthOf(from), seconds });
    from = to;
  }
  return pieces;
};

const idleMs = (env: CapEnv): number => {
  const value = Number(env.SANDBOX_IDLE_TIMEOUT_MS);
  return Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_IDLE_MS;
};

const capsOf = (env: CapEnv) => {
  const caps = cloudAgentCaps(env);
  return caps.monthlyHours > 0 || caps.maxConcurrent > 0 ? caps : null;
};

// Every write for a run is conditioned on the same still-present row, so of two settlers that read the same run only
// the first books anything. A stale settle also requires the heartbeat it read, so a run that was touched since is left
// alone. Because `sandbox` is the primary key of `cloud_container_runs`, multiple distinct stale runs can settle inside
// one D1 batch transaction without interfering with each other.
const settleRowStatements = (
  db: D1Database,
  run: { sandbox: string; started_at: number },
  endedAt: number,
  staleLastSeen?: number,
): D1PreparedStatement[] => {
  const match =
    staleLastSeen === undefined
      ? { sql: "sandbox = ? AND started_at = ?", args: [run.sandbox, run.started_at] }
      : { sql: "sandbox = ? AND started_at = ? AND last_seen = ?", args: [run.sandbox, run.started_at, staleLastSeen] };
  return [
    ...secondsByMonth(run.started_at, endedAt).map(({ month, seconds }) =>
      db
        .prepare(
          `INSERT INTO cloud_container_months (month, seconds)
           SELECT ?, ? FROM cloud_container_runs WHERE ${match.sql}
           ON CONFLICT(month) DO UPDATE SET seconds = seconds + excluded.seconds`,
        )
        .bind(month, seconds, ...match.args),
    ),
    db.prepare(`DELETE FROM cloud_container_runs WHERE ${match.sql}`).bind(...match.args),
  ];
};

const settleRow = async (
  db: D1Database,
  run: { sandbox: string; started_at: number },
  endedAt: number,
  staleLastSeen?: number,
): Promise<void> => {
  await db.batch(settleRowStatements(db, run, endedAt, staleLastSeen));
};

const concurrencyRefusal = (maxConcurrent: number): CloudAgentCapError =>
  new CloudAgentCapError(
    `This Stella server runs at most ${maxConcurrent} cloud containers at once, and that many are busy. Wait for one to finish, or run the agent on one of your computers. (The owner can raise STELLA_CLOUD_AGENT_MAX_CONCURRENT.)`,
  );

/**
 * Books a slot for `sandbox` before its container starts and returns the lease it holds (its run's `started_at`), or
 * null when no caps apply. The capacity check and the booking are one conditional write, so two sandboxes starting at
 * once can't both take the last slot; a sandbox that already holds a row keeps it.
 */
export const admitContainerStart = async (
  env: CapEnv,
  sandbox: string,
  now = Date.now(),
  options?: { spare?: boolean },
): Promise<number | null> => {
  const spare = options?.spare === true;
  const caps = await readContainerCaps(env, sandbox, now, { spare });
  if (!caps) return null;
  const effectiveMaxConcurrent =
    spare && caps.maxConcurrent > 0 ? Math.max(0, caps.maxConcurrent - 1) : caps.maxConcurrent;
  const booked = await env.DB!
    .prepare(
      `INSERT INTO cloud_container_runs (sandbox, started_at, last_seen)
       SELECT ?, ?, ?
       WHERE ? <= 0
          OR EXISTS (SELECT 1 FROM cloud_container_runs WHERE sandbox = ?)
          OR (SELECT COUNT(*) FROM cloud_container_runs WHERE sandbox != ?) < ?
       ON CONFLICT(sandbox) DO UPDATE SET last_seen = excluded.last_seen
       RETURNING started_at`,
    )
    .bind(sandbox, now, now, caps.maxConcurrent, sandbox, sandbox, effectiveMaxConcurrent)
    .first<{ started_at: number }>();
  if (!booked) throw concurrencyRefusal(caps.maxConcurrent);
  return booked.started_at;
};

export const checkContainerCaps = async (env: CapEnv, sandbox = "", now = Date.now()): Promise<boolean> =>
  (await readContainerCaps(env, sandbox, now)) !== null;

const readContainerCaps = async (
  env: CapEnv,
  sandbox: string,
  now: number,
  options?: { spare?: boolean },
): Promise<ReturnType<typeof cloudAgentCaps> | null> => {
  const caps = capsOf(env);
  if (!caps || !env.DB) return null;
  const db = env.DB;
  const idle = idleMs(env);
  const cutoff = now - idle - CAP_RENEW_EVERY_MS;
  const currentMonth = caps.monthlyHours > 0 ? monthOf(now) : null;
  const initialQueries: D1PreparedStatement[] = [
    db.prepare("SELECT sandbox, started_at, last_seen FROM cloud_container_runs"),
  ];
  if (currentMonth !== null) {
    initialQueries.push(
      db.prepare("SELECT seconds FROM cloud_container_months WHERE month = ?").bind(currentMonth),
    );
  }
  const initialResults = await db.batch(initialQueries);
  const allRuns = (initialResults[0]?.results ?? []) as Array<{
    sandbox: string;
    started_at: number;
    last_seen: number;
  }>;
  let monthSeconds =
    currentMonth !== null
      ? ((initialResults[1]?.results?.[0] as { seconds: number } | undefined)?.seconds ?? 0)
      : 0;
  const stale: Array<{ sandbox: string; started_at: number; last_seen: number }> = [];
  let running: Array<{ sandbox: string; started_at: number }> = [];
  for (const row of allRuns) {
    if (row.last_seen < cutoff) stale.push(row);
    else if (row.sandbox !== sandbox) running.push(row);
  }
  if (stale.length > 0) {
    const settleBatch = stale.flatMap((row) =>
      settleRowStatements(db, row, row.last_seen + idle, row.last_seen),
    );
    // Read both live runs and settled month totals inside the same batch transaction so concurrency
    // and monthly-hour checks evaluate one consistent DB snapshot after stale settlement.
    const runsIdx = settleBatch.length;
    settleBatch.push(
      db.prepare("SELECT sandbox, started_at FROM cloud_container_runs WHERE sandbox != ?").bind(sandbox),
    );
    const monthIdx = currentMonth !== null ? settleBatch.length : -1;
    if (currentMonth !== null) {
      settleBatch.push(
        db.prepare("SELECT seconds FROM cloud_container_months WHERE month = ?").bind(currentMonth),
      );
    }
    const settleResults = await db.batch(settleBatch);
    running = (settleResults[runsIdx]?.results ?? []) as Array<{
      sandbox: string;
      started_at: number;
    }>;
    if (monthIdx >= 0) {
      const monthRow = settleResults[monthIdx]?.results?.[0] as
        | { seconds: number }
        | undefined;
      monthSeconds = monthRow?.seconds ?? 0;
    }
  }
  const effectiveMaxConcurrent =
    options?.spare === true && caps.maxConcurrent > 0
      ? Math.max(0, caps.maxConcurrent - 1)
      : caps.maxConcurrent;
  if (caps.maxConcurrent > 0 && running.length >= effectiveMaxConcurrent) {
    throw concurrencyRefusal(caps.maxConcurrent);
  }
  if (caps.monthlyHours > 0) {
    const since = monthStart(now);
    const usedSeconds =
      monthSeconds +
      running.reduce((sum, row) => sum + Math.max(0, (now - Math.max(row.started_at, since)) / 1000), 0);
    if (usedSeconds >= caps.monthlyHours * 3600) {
      throw new CloudAgentCapError(
        `This Stella server's cloud agents have used their ${caps.monthlyHours} container-hours for this month, so cloud agents are paused until the 1st. Run agents on one of your computers meanwhile. (The owner can raise STELLA_CLOUD_AGENT_MONTHLY_HOURS.)`,
      );
    }
  }
  return caps;
};

export const containerCapsEnabled = (env: CapEnv): boolean => capsOf(env) !== null && env.DB !== undefined;

/**
 * Renews the exact lease `lease` names for a container that is still running and returns the lease it now holds. A
 * lease that is gone (settled as stale while the container ran on) is booked again from `now`, without a capacity
 * check: the container is running, so it occupies a slot whether or not one was free. Returns null when no caps apply.
 */
export const renewContainerLease = async (
  env: CapEnv,
  sandbox: string,
  lease: number | undefined,
  now = Date.now(),
): Promise<number | null> => {
  if (!containerCapsEnabled(env)) return null;
  const db = env.DB!;
  if (lease !== undefined) {
    const renewed = await db
      .prepare("UPDATE cloud_container_runs SET last_seen = ? WHERE sandbox = ? AND started_at = ?")
      .bind(now, sandbox, lease)
      .run();
    if (renewed.meta.changes > 0) return lease;
  }
  const held = await db
    .prepare(
      `INSERT INTO cloud_container_runs (sandbox, started_at, last_seen) VALUES (?, ?, ?)
       ON CONFLICT(sandbox) DO UPDATE SET last_seen = excluded.last_seen
       RETURNING started_at`,
    )
    .bind(sandbox, now, now)
    .first<{ started_at: number }>();
  return held?.started_at ?? null;
};

/** Books the run of `sandbox` and frees its slot; with `lease`, only that exact run. */
export const settleContainer = async (
  env: CapEnv,
  sandbox: string,
  now = Date.now(),
  lease?: number,
): Promise<void> => {
  if (!capsOf(env) || !env.DB) return;
  if (lease !== undefined) {
    await settleRow(env.DB, { sandbox, started_at: lease }, now);
    return;
  }
  const row = await env.DB.prepare("SELECT started_at FROM cloud_container_runs WHERE sandbox = ?")
    .bind(sandbox)
    .first<{ started_at: number }>();
  if (row) {
    await settleRow(env.DB, { sandbox, started_at: row.started_at }, now);
  }
};
