import type { IdentityLevel } from "@stella/contracts/gateway/api";
import { empty } from "../args.js";
import { RpcError } from "../errors.js";
import { enforceOwnerRateLimit } from "../rate-limit.js";
import { log } from "../../build-session/shared/keys.js";
import {
  sessionRevokedBy,
  type SessionHolder,
  type SessionRevocations,
} from "../../session-revocation.js";
import type { OwnerContext, OwnerDb, OwnerDomain, OwnerPurgeMode } from "../registry.js";
import { REMINDER_RETURN_JOB, SCHEDULE_FIRE_JOB } from "./schedules.js";

export const ACCOUNT_PURGE_JOB = "account.purge";
export const ACCOUNT_PURGE_JOB_ID = "account.purge";

const ACCOUNT_MIGRATION = {
  id: "account.1-owner-state",
  statements: [
    `CREATE TABLE owner_state (
       id INTEGER PRIMARY KEY CHECK (id = 1),
       generation TEXT NOT NULL,
       writable INTEGER NOT NULL,
       closed INTEGER NOT NULL,
       is_anonymous INTEGER NOT NULL,
       identity_level INTEGER NOT NULL,
       min_iat_ms INTEGER NOT NULL,
       purge_request_id TEXT,
       purge_mode TEXT
     )`,
  ],
};

const ACCOUNT_REVOKED_SESSIONS_MIGRATION = {
  id: "account.2-revoked-sessions",
  statements: [
    `CREATE TABLE revoked_sessions (
       session_id TEXT PRIMARY KEY,
       until_ms INTEGER NOT NULL
     )`,
  ],
};

const ACCOUNT_DELETION_HOLD_MIGRATION = {
  id: "account.3-deletion-hold",
  statements: ["ALTER TABLE owner_state ADD COLUMN deletion_hold INTEGER NOT NULL DEFAULT 0"],
};

const ACCOUNT_CONVERSATION_SOCKETS_MIGRATION = {
  id: "account.4-conversation-sockets",
  statements: [
    `CREATE TABLE conversation_sockets (
       conversation_id TEXT PRIMARY KEY,
       noted_at INTEGER NOT NULL
     )`,
  ],
};

const REVOKED_SESSION_HOLD_MS = 20 * 60_000;

export type OwnerState = {
  generation: string;
  writable: boolean;
  closed: boolean;
  deletionHold: boolean;
  identityLevel: IdentityLevel;
  minIatMs: number;
  purge: { requestId: string; mode: OwnerPurgeMode } | null;
};

type OwnerStateRow = {
  generation: string;
  writable: number;
  closed: number;
  is_anonymous: number;
  identity_level: number;
  min_iat_ms: number;
  purge_request_id: string | null;
  purge_mode: string | null;
  deletion_hold?: number;
};

const toIdentityLevel = (value: unknown): IdentityLevel =>
  value === 2 || value === 3 ? value : 1;

const OWNER_STATE_CACHE_KEY = "account:owner_state";
const REVOKED_SESSIONS_CACHE_KEY = "account:revoked_sessions";

type CachedRevokedSessions = { entries: Array<{ sessionId: string; untilMs: number }> };

export const invalidateOwnerState = (db: OwnerDb): void => {
  db.memory?.delete(OWNER_STATE_CACHE_KEY);
};

const invalidateRevokedSessions = (db: OwnerDb): void => {
  db.memory?.delete(REVOKED_SESSIONS_CACHE_KEY);
};

export const readOwnerState = (db: OwnerDb): OwnerState => {
  const cached = db.memory?.get(OWNER_STATE_CACHE_KEY) as OwnerState | undefined;
  if (cached) return cached;
  let row = db.one<OwnerStateRow>("SELECT * FROM owner_state WHERE id = 1");
  if (!row) {
    db.run(
      `INSERT INTO owner_state (id, generation, writable, closed, is_anonymous, identity_level, min_iat_ms)
       VALUES (1, ?, 1, 0, 0, 1, 0)`,
      crypto.randomUUID(),
    );
    row = db.one<OwnerStateRow>("SELECT * FROM owner_state WHERE id = 1")!;
  }
  const state: OwnerState = {
    generation: row.generation,
    writable: row.writable === 1 && row.deletion_hold !== 1,
    closed: row.closed === 1,
    deletionHold: row.deletion_hold === 1,
    identityLevel: toIdentityLevel(row.identity_level),
    minIatMs: row.min_iat_ms,
    purge:
      row.purge_request_id && (row.purge_mode === "reset" || row.purge_mode === "delete")
        ? { requestId: row.purge_request_id, mode: row.purge_mode }
        : null,
  };
  db.memory?.set(OWNER_STATE_CACHE_KEY, state);
  return state;
};

export const ACCOUNT_RESETTING_REASON = "account_resetting";
export const accountResettingError = (): RpcError =>
  new RpcError("UNAVAILABLE", "Stella is still deleting this account's data. Try again in a moment.", {
    retryable: true,
    retryAfterMs: 2_000,
    reason: ACCOUNT_RESETTING_REASON,
  });

export const noteCallerIdentity = (
  db: OwnerDb,
  caller: { identityLevel?: IdentityLevel },
): void => {
  const state = readOwnerState(db);
  const identityLevel = caller.identityLevel ?? state.identityLevel;
  if (state.identityLevel === identityLevel) return;
  db.run("UPDATE owner_state SET is_anonymous = 0, identity_level = ? WHERE id = 1", identityLevel);
  invalidateOwnerState(db);
};

export const readSessionRevocations = (db: OwnerDb): SessionRevocations => {
  const now = Date.now();
  let cached = db.memory?.get(REVOKED_SESSIONS_CACHE_KEY) as CachedRevokedSessions | undefined;
  if (!cached) {
    const entries = db
      .all<{ session_id: string; until_ms: number }>(
        "SELECT session_id, until_ms FROM revoked_sessions WHERE until_ms > ?",
        now,
      )
      .map((row) => ({ sessionId: row.session_id, untilMs: row.until_ms }));
    cached = { entries };
    db.memory?.set(REVOKED_SESSIONS_CACHE_KEY, cached);
  }
  return {
    minIatMs: readOwnerState(db).minIatMs,
    sessionIds: cached.entries.filter((entry) => entry.untilMs > now).map((entry) => entry.sessionId),
  };
};

export const callerSessionRevoked = (db: OwnerDb, caller: SessionHolder): boolean =>
  sessionRevokedBy(readSessionRevocations(db), caller);

export const noteConversationSocket = (db: OwnerDb, conversationId: string, now: number): void => {
  db.run(
    "INSERT OR REPLACE INTO conversation_sockets (conversation_id, noted_at) VALUES (?, ?)",
    conversationId,
    now,
  );
};

export const conversationsWithSockets = (db: OwnerDb, now: number): string[] => {
  db.run("DELETE FROM conversation_sockets WHERE noted_at <= ?", now - REVOKED_SESSION_HOLD_MS);
  return db
    .all<{ conversation_id: string }>("SELECT conversation_id FROM conversation_sockets")
    .map((row) => row.conversation_id);
};

export const forgetConversationSocket = (db: OwnerDb, conversationId: string): void => {
  db.run("DELETE FROM conversation_sockets WHERE conversation_id = ?", conversationId);
};

export const setDeletionHold = (db: OwnerDb, hold: boolean): void => {
  readOwnerState(db);
  db.run("UPDATE owner_state SET deletion_hold = ? WHERE id = 1", hold ? 1 : 0);
  invalidateOwnerState(db);
};

export const beginOwnerPurge = (ctx: OwnerContext, mode: OwnerPurgeMode): void => {
  const state = readOwnerState(ctx.db);
  if (mode === "reset") {
    if (state.closed) throw new RpcError("CONFLICT", "Your account is being deleted.");
    if (state.purge) return;
    const generation = crypto.randomUUID();
    ctx.db.run(
      `UPDATE owner_state SET generation = ?, writable = 0, purge_request_id = ?, purge_mode = 'reset' WHERE id = 1`,
      generation,
      `reset:${generation}`,
    );
  } else {
    // A new generation on first close: every writer still holding the old one (a late completion, an internal
    // call, an owner event) is refused as stale from here on.
    ctx.db.run(
      `UPDATE owner_state SET generation = CASE WHEN closed = 1 THEN generation ELSE ? END,
         writable = 0, closed = 1, purge_request_id = ?, purge_mode = 'delete' WHERE id = 1`,
      crypto.randomUUID(),
      state.purge?.requestId ?? `close:${ctx.ownerId}`,
    );
  }
  invalidateOwnerState(ctx.db);
  ctx.jobs.schedule(ACCOUNT_PURGE_JOB, ctx.now, {}, { id: ACCOUNT_PURGE_JOB_ID });
};

const cancelScheduleFires = (ctx: OwnerContext): void => {
  const fires = ctx.db.all<{ id: string }>(
    "SELECT id FROM owner_jobs WHERE kind IN (?, ?)",
    SCHEDULE_FIRE_JOB,
    REMINDER_RETURN_JOB,
  );
  for (const fire of fires) ctx.jobs.cancel(fire.id);
};

const resetAccount = (ctx: OwnerContext): null => {
  enforceOwnerRateLimit(
    ctx.db,
    ctx.now,
    "account.reset",
    { count: 5, windowMs: 60_000 },
    "Too many account reset attempts. Please wait a minute and try again.",
  );
  beginOwnerPurge(ctx, "reset");
  cancelScheduleFires(ctx);
  return null;
};

const PURGE_WAIT_BASE_MS = 5_000;
const PURGE_WAIT_MAX_MS = 30 * 60_000;
const PURGE_WAIT_LOUD_AFTER = 12;

const runAccountPurge = async (ctx: OwnerContext, payload: unknown): Promise<void> => {
  const { purge } = readOwnerState(ctx.db);
  if (!purge) return;
  const { pending, progressed } = await ctx.host.purgeOwner(purge.mode, purge.requestId);
  if (pending.length > 0) {
    const previous = (payload as { waits?: unknown } | null)?.waits;
    // A pass that erased a bounded slice and stopped carries on at once, not after a backoff.
    const waits = progressed ? 0 : (typeof previous === "number" && Number.isSafeInteger(previous) ? previous : 0) + 1;
    if (progressed) {
      ctx.jobs.schedule(ACCOUNT_PURGE_JOB, ctx.now, { waits }, { id: ACCOUNT_PURGE_JOB_ID });
      return;
    }
    log(waits >= PURGE_WAIT_LOUD_AFTER ? "error" : "info", "owner_purge_waiting", {
      mode: purge.mode,
      pending,
      waits,
    });
    ctx.jobs.schedule(
      ACCOUNT_PURGE_JOB,
      ctx.now + Math.min(PURGE_WAIT_MAX_MS, PURGE_WAIT_BASE_MS * 2 ** (waits - 1)),
      { waits },
      { id: ACCOUNT_PURGE_JOB_ID },
    );
    return;
  }
  ctx.db.run(
    `UPDATE owner_state SET purge_request_id = NULL, purge_mode = NULL, writable = ?
     WHERE id = 1 AND purge_request_id = ? AND purge_mode = ? AND closed = ?`,
    purge.mode === "reset" ? 1 : 0,
    purge.requestId,
    purge.mode,
    purge.mode === "reset" ? 0 : 1,
  );
  invalidateOwnerState(ctx.db);
};

const isSessionId = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 256;

const holdRevokedSession = (db: OwnerDb, sessionId: string, now: number): void => {
  db.run(
    "INSERT OR REPLACE INTO revoked_sessions (session_id, until_ms) VALUES (?, ?)",
    sessionId,
    now + REVOKED_SESSION_HOLD_MS,
  );
  invalidateRevokedSessions(db);
};

const parseSessionsRevoked = (args: unknown): { minIatMs: number; sessionIds: string[] } => {
  const { minIatMs, sessionIds = [] } = (args ?? {}) as { minIatMs?: unknown; sessionIds?: unknown };
  if (typeof minIatMs !== "number" || !Number.isSafeInteger(minIatMs) || minIatMs <= 0) {
    throw new RpcError("BAD_REQUEST", "minIatMs must be a timestamp.");
  }
  if (!Array.isArray(sessionIds) || !sessionIds.every(isSessionId)) {
    throw new RpcError("BAD_REQUEST", "sessionIds must be a list of session ids.");
  }
  return { minIatMs, sessionIds };
};

export const accountDomain: OwnerDomain = {
  name: "account",
  migrations: [
    ACCOUNT_MIGRATION,
    ACCOUNT_REVOKED_SESSIONS_MIGRATION,
    ACCOUNT_DELETION_HOLD_MIGRATION,
    ACCOUNT_CONVERSATION_SOCKETS_MIGRATION,
  ],
  calls: {
    "account.reset": {
      scope: "owner",
      parse: empty(),
      handler: resetAccount,
    },
  },
  views: {
    "account.resetStatus": {
      parse: empty(),
      read: (ctx) => ({
        resetting:
          ctx.db.one<{ purge_mode: string | null }>("SELECT purge_mode FROM owner_state WHERE id = 1")
            ?.purge_mode === "reset",
      }),
    },
  },
  internal: {
    "account.sessionsRevoked": (ctx, args) => {
      const { minIatMs, sessionIds } = parseSessionsRevoked(args);
      readOwnerState(ctx.db);
      ctx.db.run("UPDATE owner_state SET min_iat_ms = MAX(min_iat_ms, ?) WHERE id = 1", minIatMs);
      invalidateOwnerState(ctx.db);
      ctx.db.run("DELETE FROM revoked_sessions WHERE until_ms <= ?", ctx.now);
      invalidateRevokedSessions(ctx.db);
      for (const sessionId of sessionIds) holdRevokedSession(ctx.db, sessionId, ctx.now);
      return null;
    },
    "account.sessionRevoked": (ctx, args) => {
      const sessionId = (args as { sessionId?: unknown } | null)?.sessionId;
      if (!isSessionId(sessionId)) {
        throw new RpcError("BAD_REQUEST", "sessionId is required.");
      }
      ctx.db.run("DELETE FROM revoked_sessions WHERE until_ms <= ?", ctx.now);
      invalidateRevokedSessions(ctx.db);
      holdRevokedSession(ctx.db, sessionId, ctx.now);
      return null;
    },
  },
  jobs: {
    [ACCOUNT_PURGE_JOB]: { run: runAccountPurge, maxAttempts: Number.POSITIVE_INFINITY },
  },
};
