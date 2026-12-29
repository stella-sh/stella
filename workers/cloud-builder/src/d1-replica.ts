import { DurableObject, waitUntil } from "cloudflare:workers";
import { forkDelayed } from "@stella/node-shared/shared/effect-timers.js";
import { log } from "./build-session/shared/keys.js";

export type D1Reader = Pick<D1DatabaseSession, "prepare" | "batch">;

type Read = { sql: string; params: unknown[] };

/**
 * Reads a D1 replica from a chosen region. A session goes to the nearest copy, and for anyone near the
 * primary that is the primary itself, so the caller's own region can't be relied on to miss it.
 */
export class D1ReplicaReader extends DurableObject<Cloudflare.Env> {
  async read(reads: Read[]): Promise<D1Result[] | null> {
    if (!this.env.DB) return null;
    const session = this.env.DB.withSession("first-unconstrained");
    const results = await session.batch(reads.map(({ sql, params }) => session.prepare(sql).bind(...params)));
    return results.every((result) => result.meta.served_by_primary === false) ? results : null;
  }

  async skipUntil(untilMs: number): Promise<void> {
    await this.ctx.storage.put("skipUntil", untilMs);
  }

  async skipping(): Promise<boolean> {
    return Date.now() < ((await this.ctx.storage.get<number>("skipUntil")) ?? 0);
  }
}

const skipsOf = (env: Pick<Cloudflare.Env, "D1_REPLICA_READERS">, userId: string) =>
  env.D1_REPLICA_READERS.getByName(`skips:${userId}`);

/** Sends an account's reads to the primary only, for when its owner gate couldn't be told that a session ended. */
export const skipReplicasFor = async (
  env: Pick<Cloudflare.Env, "D1_REPLICA_READERS">,
  userId: string,
  forMs: number,
): Promise<void> => {
  if (env.D1_REPLICA_READERS) await skipsOf(env, userId).skipUntil(Date.now() + forMs);
};

export const replicasSkippedFor = async (
  env: Pick<Cloudflare.Env, "D1_REPLICA_READERS">,
  userId: string,
): Promise<boolean> => await skipsOf(env, userId).skipping();

type ReplicaEnv = Pick<Cloudflare.Env, "DB" | "D1_REPLICA_READERS">;

const REGIONS = ["enam", "weur"] as const satisfies readonly DurableObjectLocationHint[];
const WARM_EVERY_MS = 30_000;

const readFrom = async (env: ReplicaEnv, region: (typeof REGIONS)[number], reads: Read[]): Promise<D1Result[]> => {
  const results = await env.D1_REPLICA_READERS.getByName(region, { locationHint: region }).read(reads);
  if (!results) throw new Error("D1 sent the read to the primary.");
  return results as D1Result[];
};

const readReplicas = async (env: ReplicaEnv, reads: Read[]): Promise<D1Result[]> =>
  await Promise.any(REGIONS.map((region) => readFrom(env, region, reads)));

class ReplicaStatement {
  constructor(
    readonly env: ReplicaEnv,
    readonly sql: string,
    readonly params: unknown[] = [],
  ) {}
  bind(...params: unknown[]): ReplicaStatement {
    return new ReplicaStatement(this.env, this.sql, params);
  }
  async all(): Promise<D1Result | undefined> {
    return (await readReplicas(this.env, [this.read]))[0];
  }
  async first(): Promise<unknown> {
    return (await this.all())?.results[0] ?? null;
  }
  get read(): Read {
    return { sql: this.sql, params: this.params };
  }
}

const replicaOf = (env: ReplicaEnv): D1Reader =>
  ({
    prepare: (sql: string) => new ReplicaStatement(env, sql),
    batch: async (statements: ReplicaStatement[]) =>
      await readReplicas(env, statements.map((statement) => statement.read)),
  }) as unknown as D1Reader;

let warmedAt = 0;

/** D1 sends a region's reads to the primary until its replica has seen some, which is too late once the primary is stuck. */
const keepReplicasWarm = (env: ReplicaEnv): void => {
  const now = Date.now();
  if (now - warmedAt < WARM_EVERY_MS) return;
  warmedAt = now;
  waitUntil(Promise.allSettled(REGIONS.map((region) => readFrom(env, region, [{ sql: "SELECT 1", params: [] }]))));
};

// One isolate can see many unrelated sign-in reads during a D1 pause. After a replica
// had to answer, give subsequent reads a short head start on failover. Still issue the
// primary and use exactly the same freshness and revocation checks. A fast hedge alone
// never extends the window, so ordinary cross-region latency can't keep it open.
const PAUSE_HINT_MS = 5_000;
const PAUSED_PRIMARY_WAIT_MS = 200;
let pauseHintUntil = 0;

type Answer<T> = { from: "primary" | "replica"; value: T };

/**
 * The primary's answer, or a read replica's once the primary has failed or been silent for `waitMs`.
 * D1 can hold every query to a primary for tens of seconds without an error. A replica can lag behind it,
 * so `replica` returns null for whatever only the primary may decide. A deployment without the binding uses
 * the primary only.
 */
export const primaryOrReplica = async <T>(
  read: string,
  env: ReplicaEnv,
  primary: Promise<T>,
  replica: (db: D1Reader) => Promise<T | null>,
  waitMs = 1_000,
): Promise<T> => {
  if (!env.D1_REPLICA_READERS) return await primary;
  keepReplicasWarm(env);
  let failure: { error: unknown } | null = null;
  const fromPrimary = primary.then(
    (value): Answer<T> => ({ from: "primary", value }),
    (error: unknown) => {
      failure = { error };
      return null;
    },
  );
  const delay = Date.now() < pauseHintUntil ? Math.min(PAUSED_PRIMARY_WAIT_MS, waitMs) : waitMs;
  let stopTimer = (): void => undefined;
  const silent = new Promise<null>((resolve) => {
    stopTimer = forkDelayed(delay, () => resolve(null));
  });
  const early = await Promise.race([fromPrimary, silent]);
  stopTimer();
  if (early) return early.value;
  const fromReplica = (async (): Promise<Answer<T> | null> => {
    const value = await replica(replicaOf(env));
    return value === null ? null : { from: "replica", value };
  })().catch((error: unknown) => {
    log("info", "d1_replica_unavailable", { read, message: error instanceof Error ? error.message : String(error) });
    return null;
  });
  const answer = await Promise.race([
    fromPrimary.then((found) => found ?? fromReplica),
    fromReplica.then((found) => found ?? fromPrimary),
  ]);
  if (!answer) throw (failure as { error: unknown } | null)?.error;
  if (answer.from === "replica") {
    if (delay === waitMs && !failure) pauseHintUntil = Date.now() + PAUSE_HINT_MS;
    log("info", "d1_replica_answered", { read, primaryFailed: failure !== null, waitMs: delay });
  }
  return answer.value;
};

/** The newest sign-in write a copy holds. Production signs people in all the time, so a copy whose newest one is old is behind. */
export const REPLICA_NEWEST_WRITE_SQL = 'SELECT max("lastRequest") AS at FROM "rateLimit"';

/**
 * `query` on the primary (retried by `primary`), or on a replica that is at most `maxLagMs` behind once the primary
 * has failed or been silent for a second. A staler copy leaves the answer to the primary.
 */
export const readFreshPrimaryOrReplica = async <T>(
  read: string,
  env: ReplicaEnv,
  maxLagMs: number,
  primary: Promise<T>,
  query: (db: D1Reader) => D1PreparedStatement[],
  answer: (results: D1Result[]) => T,
): Promise<T> =>
  await primaryOrReplica(read, env, primary, async (db) => {
    const [newest, ...results] = await db.batch([db.prepare(REPLICA_NEWEST_WRITE_SQL), ...query(db)]);
    const at = (newest?.results?.[0] as { at?: unknown } | undefined)?.at;
    return typeof at === "number" && Date.now() - at <= maxLagMs ? answer(results) : null;
  });

export const readPrimaryOrReplica = async <T>(
  read: string,
  env: ReplicaEnv & { DB: D1Database },
  query: (db: D1Reader) => Promise<T>,
): Promise<T> => await primaryOrReplica(read, env, query(env.DB), query);
