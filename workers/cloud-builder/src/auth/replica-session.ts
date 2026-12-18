import { createAuth } from "./auth.js";
import { replicasSkippedFor, type D1Reader } from "../d1-replica.js";
import { liveAccountRevocations, REPLICA_MAX_LAG_MS } from "../session-revocation.js";

/** Better Auth writes this table on almost every request, so its newest row dates the replica. */
export const REPLICA_NEWEST_WRITE_SQL = 'SELECT max("lastRequest") AS at FROM "rateLimit"';

export type ReplicaSession = { sessionId: string; userId: string; createdAtMs: number };

/**
 * Whether a session read from a replica is still signed in. The owner gate, not D1, decides: every sign-out
 * and sign-out-everywhere is recorded there, for 20 minutes, or else the account skips replicas for that long.
 * A closed, resetting or unknown account has no list to go by, so only the primary may answer for it.
 */
export const replicaSessionLive = async (
  env: Cloudflare.Env,
  session: ReplicaSession,
  newestWriteAt: unknown,
): Promise<boolean> => {
  if (typeof newestWriteAt !== "number" || Date.now() - newestWriteAt > REPLICA_MAX_LAG_MS) return false;
  if (!session.userId || !session.sessionId || !Number.isFinite(session.createdAtMs)) return false;
  const [revocations, skipped] = await Promise.all([
    liveAccountRevocations(env, session.userId),
    replicasSkippedFor(env, session.userId),
  ]);
  if (skipped || !revocations) return false;
  return session.createdAtMs >= revocations.minIatMs && !revocations.sessionIds.includes(session.sessionId);
};

export const replicaGetSession = async (
  request: Request,
  env: Cloudflare.Env,
  db: D1Reader,
): Promise<Response | null> => {
  const newest = await db.prepare(REPLICA_NEWEST_WRITE_SQL).first<{ at: unknown }>();
  const readOnly = Object.assign(Object.create(null), {
    prepare: (sql: string) => db.prepare(sql),
    batch: (statements: D1PreparedStatement[]) => db.batch(statements),
    exec: () => Promise.reject(new Error("A replica session is read only.")),
  }) as D1Database;
  const response = await createAuth({ ...env, DB: readOnly }).api.getSession({
    headers: request.headers,
    query: { disableRefresh: true },
    asResponse: true,
  });
  if (!response.ok) return null;
  const found = (await response.clone().json()) as {
    session?: { id?: unknown; userId?: unknown; createdAt?: unknown };
  } | null;
  const session = found?.session;
  if (typeof session?.id !== "string" || typeof session.userId !== "string") return null;
  const live = await replicaSessionLive(
    env,
    { sessionId: session.id, userId: session.userId, createdAtMs: Date.parse(String(session.createdAt)) },
    newest?.at,
  );
  return live ? response : null;
};