import { HISTORY_PURGE_READER } from "./history-purge.js";
import type { RpcResponse } from "@stella/contracts/backend/protocol";
import type { ThreadSummary } from "./history-format.js";
import { AGENT_LOG_CLOUD_HOLDER, AGENT_LOG_MOVED_REASON } from "@stella/contracts/backend/agent-logs";
import { claudeHydratedPrefix } from "@stella/contracts/cloud-native-state";
import { purgeSlice } from "./job-pace.js";
import { heldRead } from "./archive-read.js";
import { historyStore, isMade, newStoreName, noteMade, noteWrite, reach, retireStore, storeUnavailable } from "./store-home.js";
import { sha256Hex } from "../hash.js";
import { accountResettingError, readOwnerState } from "./domains/account.js";
import { assertHistoryWrite } from "./history-owner.js";
import { AGENT_LOG_SEGMENT_DELETE_JOB, agentLogsPrefix, setAgentLogHolder, stopLegacyLogArchive } from "./domains/agent-logs.js";
import { ownerPrefix, sessionErased, sessionIds, signChunks } from "./domains/claude-sessions.js";
import { orchestratorCliCompactThreadId, orchestratorCliThreadId } from "@stella/contracts/cloud-orchestrator-cli";
import { eraseSession } from "./session-purge.js";
import { number, object, optional, string } from "./args.js";
import { isUnknownOperation, RpcError, unwrapRpc } from "./errors.js";
import {
  HISTORY_READER,
  COPY_JOB,
  copyJob,
  DELETE_JOB,
  deleteThreadHistory,
  retireHistory,
  copying,
  handoffKey,
  inflightKey,
  reclaimHistoryPage,
} from "./history-copy.js";
import { historyPrefix, historyRoot, historyTables, type HistoryAuthority } from "./history-format.js";
import { enforceOwnerRateLimit } from "./rate-limit.js";
import type { OwnerContext, OwnerDb, OwnerDomain, OwnerJobs, OwnerRegistry } from "./registry.js";

export { deleteThreadHistory } from "./history-copy.js";
type Route = { incarnation: string; conversation_id: string; epoch: number; legacy: number };
const routeFor = (db: OwnerDb, thread: string) =>
  db.one<Route>("SELECT incarnation, conversation_id, epoch, legacy FROM history_routes WHERE thread_id = ?", thread);
const legacyExists = (db: OwnerDb, id: string) =>
  historyTables.some((table) => db.one(`SELECT 1 FROM ${table} WHERE thread_id = ? LIMIT 1`, id));

/** Session revocation, per-owner rate limiting and fencing remain centralized.
 * Neither a desktop nor an internal caller can address a shard by guessing an id. */
const dispatch = async (ctx: OwnerContext, name: string, args: unknown, local: () => unknown, inTurn = false): Promise<unknown> => {
  const { threadId, conversationId, holder, cwd } = (args ?? {}) as Record<string, unknown>;
  if (typeof threadId !== "string" || !threadId || threadId.length > 512) return local();
  const db = ctx.db;
  const logs = name === "agentLogs.append" || name === "agentLogs.cloudAppend";
  const chunks = name === "claudeSessions.append" || name === "claudeSessions.commitStaged";
  const syncing = chunks || name === "claudeSessions.tag";
  const write = logs || syncing || name === "claudeSessions.supersede";
  // The public tombstone precedes the first background page. A direct
  // history lookup must not expose rows still awaiting verification.
  if (!write && db.one(
    `SELECT 1 FROM conversations WHERE deleted_at IS NOT NULL AND conversation_id=coalesce(
       (SELECT conversation_id FROM agent_threads WHERE thread_id=?),
       (SELECT conversation_id FROM agent_log_holders WHERE thread_id=?),
       (SELECT nullif(conversation_id,'') FROM history_routes WHERE thread_id=?),
       (SELECT conversation_id FROM claude_sessions WHERE thread_id=? LIMIT 1))`,
    threadId, threadId, threadId, threadId,
  )) throw new RpcError("NOT_FOUND", "This conversation was deleted.");
  if (write) {
    const handoff = db.memory?.get(handoffKey(threadId)) as Promise<void> | undefined;
    if (handoff) await Promise.race([handoff, scheduler.wait(100)]);
    if (!readOwnerState(db).writable) throw accountResettingError();
    if (typeof conversationId === "string") {
      const device = (args as { deviceId?: unknown }).deviceId;
      assertHistoryWrite(ctx, threadId, conversationId, typeof device === "string" ? device : undefined);
    }
  }
  if (name === "agentLogs.append" && (typeof holder !== "string" || !holder.startsWith("device:"))) {
    throw new RpcError("BAD_REQUEST", "Only a computer writes an agent’s log here.");
  }
  if (
    write &&
    typeof conversationId === "string" &&
    db.one("SELECT 1 FROM conversations WHERE conversation_id = ? AND deleted_at IS NOT NULL", conversationId)
  ) {
    if (syncing) throw sessionErased();
    throw new RpcError("NOT_FOUND", "This conversation was deleted.");
  }
  if (syncing && ctx.storage.kv.get<string[]>(ERASED_SESSIONS_PREFIX + threadId)?.includes(String((args as { sessionId?: unknown }).sessionId))) {
    throw sessionErased();
  }
  // After an erase only a session begun from the cleaned conversation may be synced; one that doesn't say may be older.
  if (syncing) {
    const erased = ctx.storage.kv.get<number>(ERASED_EPOCH_PREFIX + threadId);
    if (erased !== undefined && !(Number((args as { erasedEpoch?: unknown }).erasedEpoch) >= erased)) throw sessionErased();
  }
  let route = routeFor(db, threadId);
  // Released desktops send supersede only after tag. A delayed delivery
  // must not recreate an unscoped route after the session was erased.
  if (name === "claudeSessions.supersede" && !route && db.one("SELECT 1 FROM history_enabled") &&
      !db.one("SELECT 1 FROM claude_sessions WHERE thread_id=? LIMIT 1", threadId)) throw sessionErased();
  const retiring = !route && db.one("SELECT 1 FROM history_deletions WHERE legacy = 1 AND thread_id = ?", threadId);
  if (retiring && !write) throw new RpcError("NOT_FOUND", "This history was erased.");
  // The reader release never creates a route. Once activated, even the
  // rollback release must keep new writes out of the legacy tables.
  const activated = write && !route && !!db.one("SELECT 1 FROM history_enabled");
  const eligible = activated && copying(db)?.thread_id !== threadId && (retiring || !legacyExists(db, threadId));
  const preparingUpload =
    name === "claudeSessions.commitStaged" &&
    (args as { prepare?: boolean }).prepare &&
    !(args as { buffered?: Uint8Array }).buffered;
  if ((route || eligible) && (logs || chunks) && !preparingUpload)
    enforceOwnerRateLimit(
      db,
      ctx.now,
      logs ? "agentLogs.append" : "claudeSessions.append",
      { count: 1_200, windowMs: 60_000 },
      "Sync is going too fast. It will retry shortly.",
    );
  if (eligible) {
    const home = db.one<{ conversation_id: string }>(
      "SELECT conversation_id FROM agent_threads WHERE thread_id = ?",
      threadId,
    );
    route = {
      incarnation: newStoreName(db),
      conversation_id: home?.conversation_id ?? (typeof conversationId === "string" ? conversationId : ""),
      epoch: 0,
      legacy: 0,
    };
    db.run(
      "INSERT INTO history_routes(thread_id, conversation_id, incarnation) VALUES (?, ?, ?)",
      threadId,
      route.conversation_id,
      route.incarnation,
    );
  }
  if (!route) {
    if (!write) {
      const answer = await local();
      // A multi-page search can have yielded to R2 at the exact cutover.
      // Re-read from the authority rather than returning a truncated suffix.
      return routeFor(db, threadId) ? dispatch(ctx, name, args, local, inTurn) : answer;
    }
    if (retiring) {
      if (syncing) throw sessionErased();
      throw new RpcError("UNAVAILABLE", "Previous history is still being removed. Please retry.");
    }
    const key = inflightKey(threadId);
    const memory = db.memory!;
    memory.set(key, Number(memory.get(key) ?? 0) + 1);
    try {
      return await local();
    } finally {
      const remaining = Number(memory.get(key)) - 1;
      if (remaining) memory.set(key, remaining);
      else memory.delete(key);
    }
  }
  // Everything above may have changed by the time it is this read's turn.
  if (!write && !inTurn) return heldRead(db, "history", () => dispatch(ctx, name, args, local, true));
  if (write && !route.conversation_id && typeof conversationId === "string") {
    db.run("UPDATE history_routes SET conversation_id = ? WHERE thread_id = ?", conversationId, threadId);
    route.conversation_id = conversationId;
  }
  let held = db.one<{ holder: string; cwd: string | null }>(
    "SELECT holder, cwd FROM agent_log_holders WHERE thread_id = ?",
    threadId,
  );
  if (logs) {
    const author = name === "agentLogs.cloudAppend" ? AGENT_LOG_CLOUD_HOLDER : String(holder);
    if (held && held.holder !== author)
      throw new RpcError("CONFLICT", "This agent moved.", { reason: AGENT_LOG_MOVED_REASON });
    if (!held) {
      setAgentLogHolder(db, { threadId, conversationId: route.conversation_id, holder: author, now: ctx.now });
      held = { holder: author, cwd: null };
    }
  }
  const id: HistoryAuthority = {
    ownerId: ctx.ownerId,
    threadId,
    incarnation: route.incarnation,
    conversationId: route.conversation_id,
    epoch: route.epoch,
    holder: held?.holder ?? null,
    cwd: held?.cwd ?? null,
    made: isMade(db, route.incarnation),
  };
  let answer: { response: RpcResponse; summary?: ThreadSummary; revision?: number };
  try {
    answer = await reach(historyStore(ctx, route.incarnation).operate(id, name, args));
  } catch (error) {
    if (write) noteWrite(db, () => `${name} ${threadId}`, false);
    throw error;
  }
  const { response, summary, revision } = answer;
  if (write) noteWrite(db, () => `${name} ${threadId}`, response.ok || response.error.code !== "UNAVAILABLE");
  // Its Worker is a release behind. "Not found" here would read as a history with nothing in it.
  if (!response.ok && isUnknownOperation(response.error)) throw storeUnavailable();
  const current = routeFor(db, threadId);
  if (!current || current.incarnation !== route.incarnation) {
    if (syncing) throw sessionErased();
    throw new RpcError("NOT_FOUND", "This history was erased.");
  }
  if (write && response.ok) noteMade(db, route.incarnation);
  const value = await signChunks(ctx, name, unwrapRpc(response));
  if (summary && revision !== undefined) {
    db.run(
      `UPDATE history_routes SET entries = ?, synced_at = ?, tool = ?, since = ?, revision = ?
      WHERE thread_id = ? AND revision < ?`,
      summary.entries,
      summary.syncedAt,
      summary.tool,
      summary.since,
      revision,
      threadId,
      revision,
    );
    if (typeof cwd === "string" && current.epoch === route.epoch) {
      db.run(
        "UPDATE agent_log_holders SET cwd = ?, cwd_holder = holder WHERE thread_id = ? AND (cwd IS NOT ? OR cwd_holder IS NOT holder)",
        cwd,
        threadId,
        cwd,
      );
    }
  }
  return value;
};

// PUT happens on the request Worker, between two metadata-only calls. Keep
// the outstanding upload fenced even if the gate hibernates between them.
// A lost Worker cannot hold up erasure permanently: it may start PUT for
// only the first minute; the much longer drain lease also covers a slow PUT.
const STAGED_UPLOADS = {
  id: "history.1-upload-drain",
  statements: [
    "CREATE TABLE history_uploads(ticket TEXT PRIMARY KEY,thread_id TEXT NOT NULL,conversation_id TEXT NOT NULL,expires INTEGER NOT NULL)",
    "CREATE INDEX history_uploads_thread ON history_uploads(thread_id)",
    "CREATE INDEX history_uploads_expire ON history_uploads(expires)",
  ],
};
const pruneUploads = (db: OwnerDb) => db.run("DELETE FROM history_uploads WHERE expires<?", Date.now());
const routedCommit = async (ctx: OwnerContext, raw: unknown, invoke: (args: unknown) => unknown) => {
  const { ticket, ...args } = (raw ?? {}) as Record<string, unknown>;
  const { db } = ctx;
  if (typeof ticket === "string") {
    const pending = db.one<{ thread_id: string; conversation_id: string; expires: number }>(
      "SELECT thread_id,conversation_id,expires FROM history_uploads WHERE ticket=?",
      ticket,
    );
    if (!pending || pending.thread_id !== args.threadId || pending.conversation_id !== args.conversationId || pending.expires < Date.now())
      throw new RpcError("UNAVAILABLE", "Session storage moved. Retry the upload.");
    try {
      if (db.one("SELECT 1 FROM history_deletions WHERE thread_id=?", pending.thread_id)) {
        // A ticket for a retired incarnation is terminal. A different, live
        // incarnation can retry after the old prefix has drained.
        const current = routeFor(db, pending.thread_id);
        if (!current || typeof args.planned !== "string" || !args.planned.endsWith(`/${current.incarnation}/`))
          throw sessionErased();
        throw new RpcError("UNAVAILABLE", "Session storage moved. Retry the upload.");
      }
      return await invoke(args);
    } finally {
      db.run("DELETE FROM history_uploads WHERE ticket=?", ticket);
    }
  }
  const result = (await invoke(args)) as { upload?: string };
  if (!result.upload || args.prepare !== true || typeof args.threadId !== "string") return result;
  const retiring = db.one("SELECT 1 FROM history_deletions WHERE thread_id=?", args.threadId);
  if (retiring && !routeFor(db, args.threadId)) throw sessionErased();
  if (!readOwnerState(db).writable || retiring)
    throw new RpcError("UNAVAILABLE", "Session storage moved. Retry the upload.");
  pruneUploads(db);
  const token = crypto.randomUUID();
  db.run(
    "INSERT INTO history_uploads VALUES (?,?,?,?)",
    token,
    args.threadId,
    typeof args.conversationId === "string" ? args.conversationId : "",
    Date.now() + 10 * 60_000,
  );
  return { ...result, ticket: token, putBy: Date.now() + 60_000 };
};
const routed = (name: string) => name.startsWith("agentLogs.") || name.startsWith("claudeSessions.");
export const routeHistory = (registry: OwnerRegistry): void => {
  for (const [name, def] of registry.calls) {
    if (def.scope !== "owner" || !routed(name)) continue;
    registry.calls.set(name, {
      ...def,
      handler: (ctx: OwnerContext, args: Parameters<typeof def.handler>[1]) =>
        dispatch(ctx, name, args, () => def.handler(ctx, args)) as ReturnType<typeof def.handler>,
    });
  }
  for (const [name, def] of registry.internal) {
    if (routed(name))
      registry.internal.set(name, (ctx, raw) => {
        const invoke = (args: unknown) => dispatch(ctx, name, args, () => def(ctx, args));
        return name === "claudeSessions.commitStaged" ? routedCommit(ctx, raw, invoke) : invoke(raw);
      });
  }
};

export { purgeHistoryPage as deleteConversationHistory } from "./history-purge.js";

const enqueuePurge = (ctx: OwnerContext): void => {
  const partial = copying(ctx.db);
  if (partial) retireHistory(ctx.db, ctx.jobs, partial.thread_id);
  for (const { thread_id } of ctx.db.all<{ thread_id: string }>("SELECT thread_id FROM history_routes LIMIT 32")) {
    retireHistory(ctx.db, ctx.jobs, thread_id);
  }
};
type Progress = { progressed: boolean };
const erasePage = async (ctx: OwnerContext, prefix: string, progress: Progress, bucket = ctx.env.CONVERSATION_ARCHIVE) => {
  if (!bucket) throw new Error("History archive unavailable during deletion");
  const page = await bucket.list({ prefix, limit: 1000 });
  if (page.objects.length) {
    await bucket.delete(page.objects.map((o) => o.key));
    progress.progressed = true;
  }
  return !page.truncated;
};

// A transcript staged for a cloud Claude turn is deleted by the turn that loads
// it. One canceled before that leaves it here, so deletion sweeps the rest.
export const eraseStagedTranscripts = async (ctx: OwnerContext, progress: Progress, conversation?: string) =>
  erasePage(ctx, claudeHydratedPrefix(ctx.ownerId, conversation), progress, ctx.env.BACKUP_BUCKET);

const ERASED_SESSIONS_PREFIX = "claudeSessionsErased:";
const ERASED_EPOCH_PREFIX = "claudeSessionsErasedEpoch:";
const CLI_SESSION_JOB = "history.forgetCliSession";
const CLI_SESSION_RETRY_MS = 60_000;

/** Drops the note of a conversation's forgotten sessions, once the conversation itself is gone. */
export const dropForgottenSessions = (ctx: OwnerContext, conversationId: string): void => {
  ctx.storage.kv.delete(ERASED_SESSIONS_PREFIX + conversationId);
  ctx.storage.kv.delete(ERASED_EPOCH_PREFIX + conversationId);
};

/** Removes everything synced for a thread: its log, and its Claude Code sessions with their stored parts. */
export const eraseSyncedHistory = async (ctx: OwnerContext, threadId: string): Promise<void> => {
  if (ctx.db.one("SELECT 1 FROM history_enabled")) return deleteThreadHistory(ctx.db, ctx.jobs, threadId);
  const segments = ctx.db
    .all<{ segment: string }>(
      "SELECT DISTINCT segment FROM agent_log_records WHERE thread_id = ? AND segment IS NOT NULL",
      threadId,
    )
    .map((row) => row.segment);
  if (segments.length > 0) ctx.jobs.schedule(AGENT_LOG_SEGMENT_DELETE_JOB, 0, { keys: segments });
  ctx.db.run("DELETE FROM agent_log_records WHERE thread_id = ?", threadId);
  ctx.db.run("DELETE FROM agent_log_holders WHERE thread_id = ?", threadId);
  const chunks = ctx.db
    .all<{ object_key: string }>("SELECT object_key FROM claude_session_chunks WHERE thread_id = ?", threadId)
    .map((row) => row.object_key);
  if (chunks.length > 0) {
    const bucket = ctx.env.CONVERSATION_ARCHIVE;
    if (!bucket) throw new Error("Session sync storage isn't available.");
    for (let index = 0; index < chunks.length; index += 500) await bucket.delete(chunks.slice(index, index + 500));
  }
  ctx.db.run("DELETE FROM claude_session_chunks WHERE thread_id = ?", threadId);
  ctx.db.run("DELETE FROM claude_session_files WHERE thread_id = ?", threadId);
  ctx.db.run("DELETE FROM claude_session_supersessions WHERE thread_id = ?", threadId);
  ctx.db.run("DELETE FROM claude_sessions WHERE thread_id = ?", threadId);
};

/** The sandbox session the cloud runs this chat's Claude Code in, with its transcript; the next turn starts a new one. */
const forgetCliSession = async (ctx: OwnerContext, conversationId: string): Promise<boolean> => {
  if (!ctx.env.BUILD_SESSIONS) return true;
  const verdicts = await Promise.all(
    [orchestratorCliThreadId(conversationId), orchestratorCliCompactThreadId(conversationId)].map((name) =>
      eraseSession(ctx, name, false),
    ),
  );
  return !verdicts.includes("pending");
};

/**
 * Forgets the Claude Code sessions of a chat whose messages were erased: the copy a computer synced, the transcript
 * staged for a cloud turn and the cloud's own session. The computer keeps its file; the session it belongs to is
 * remembered here, so that computer's next upload is told the session was erased and no other computer picks it up.
 */
const forgetSession = async (ctx: OwnerContext, raw: unknown): Promise<null> => {
  const { threadId, epoch } = object({ threadId: string({ min: 1, max: 512 }), epoch: optional(number({ int: true, min: 0 })) })(raw);
  if (epoch !== undefined) ctx.storage.kv.put(ERASED_EPOCH_PREFIX + threadId, epoch);
  // A thread that moved to its own store may still have rows here.
  const moved = (await Promise.resolve(
    dispatch(ctx, "claudeSessions.ids", { threadId }, () => []),
  ).catch((error: unknown) => {
    if (error instanceof RpcError && error.code === "NOT_FOUND") return [];
    throw error;
  })) as string[];
  const synced = [...sessionIds(ctx, { threadId }), ...moved];
  if (synced.length > 0) {
    // Remembered before they go, every one of them: a computer may still hold an older session than the latest.
    const known = ctx.storage.kv.get<string[]>(ERASED_SESSIONS_PREFIX + threadId) ?? [];
    ctx.storage.kv.put(ERASED_SESSIONS_PREFIX + threadId, [...new Set([...known, ...synced])]);
    await eraseSyncedHistory(ctx, threadId);
  }
  await eraseStagedTranscripts(ctx, { progressed: false }, threadId);
  if (!(await forgetCliSession(ctx, threadId))) {
    ctx.jobs.schedule(CLI_SESSION_JOB, ctx.now + CLI_SESSION_RETRY_MS, { conversationId: threadId }, { id: `${CLI_SESSION_JOB}:${threadId}` });
  }
  return null;
};
const retireBatch = async (ctx: OwnerContext, progress: Progress = { progressed: false }) => {
  pruneUploads(ctx.db);
  const rows = ctx.db.all<{ incarnation: string; thread_id: string; legacy: number }>(
    "SELECT * FROM history_deletions LIMIT 8",
  );
  await Promise.all(
    rows.map(async ({ incarnation, thread_id: threadId, legacy }) => {
      // The older path can stage an upload before its final SQLite transaction.
      if (
        ctx.db.memory?.get(inflightKey(threadId)) ||
        ctx.db.one("SELECT 1 FROM history_uploads WHERE thread_id=?", threadId)
      )
        return;
      if (!incarnation.startsWith("legacy:")) {
        await retireStore(ctx, "history", incarnation);
        if (!(await erasePage(ctx, await historyPrefix({ ownerId: ctx.ownerId, threadId, incarnation }), progress))) return;
      }
      if (legacy) {
        for (const table of historyTables) {
          if (reclaimHistoryPage(ctx, table, threadId)) progress.progressed = true;
          if (ctx.db.one(`SELECT 1 FROM ${table} WHERE thread_id = ? LIMIT 1`, threadId)) return;
        }
      }
      // An old request Worker can have staged v1 chunks even for a routed thread.
      const suffix = `${await sha256Hex(threadId)}/`;
      if (!(await erasePage(ctx, (await agentLogsPrefix(ctx.ownerId)) + suffix, progress))) return;
      if (!(await erasePage(ctx, (await ownerPrefix(ctx.ownerId)) + suffix, progress))) return;
      ctx.db.run("DELETE FROM history_deletions WHERE incarnation = ?", incarnation);
      progress.progressed = true;
    }),
  );
  return !!ctx.db.one("SELECT 1 FROM history_deletions LIMIT 1");
};

// Account purge may start before a single helper was copied. A full-table
// DELETE with millions of indexed rows can outlive every alarm retry. Use
// the same persistent drain even for an old owner with no routes at all.
const eraseAccountPage = async (ctx: OwnerContext, progress: Progress): Promise<boolean> => {
  enqueuePurge(ctx);
  if (await retireBatch(ctx, progress)) return true;
  if (ctx.db.one("SELECT 1 FROM history_routes LIMIT 1") || ctx.db.one("SELECT 1 FROM history_uploads LIMIT 1")) return true;
  for (const table of [...historyTables, "agent_log_holders"] as const) {
    if (reclaimHistoryPage(ctx, table)) progress.progressed = true;
    if (ctx.db.one(`SELECT 1 FROM ${table} LIMIT 1`)) return true;
  }
  for (const table of ["history_purges", "history_disputes"]) {
    const column = table === "history_purges" ? "conversation_id" : "(conversation_id,thread_id)";
    const columns = table === "history_purges" ? "conversation_id" : "conversation_id,thread_id";
    if (!ctx.db.one(`SELECT 1 FROM ${table} LIMIT 1`)) continue;
    ctx.db.run(`DELETE FROM ${table} WHERE ${column} IN (SELECT ${columns} FROM ${table} LIMIT 512)`);
    progress.progressed = true;
    if (ctx.db.one(`SELECT 1 FROM ${table} LIMIT 1`)) return true;
  }
  if (ctx.db.one("SELECT 1 FROM history_conflicts LIMIT 1")) {
    ctx.db.run("DELETE FROM history_conflicts WHERE rowid IN (SELECT rowid FROM history_conflicts LIMIT 512)");
    progress.progressed = true;
    if (ctx.db.one("SELECT 1 FROM history_conflicts LIMIT 1")) return true;
  }
  if (ctx.db.memory && [...ctx.db.memory.keys()].some((key) => key.startsWith("history.writers:"))) return true;
  if (ctx.env.CONVERSATION_ARCHIVE) {
    for (const prefix of [historyRoot, agentLogsPrefix, ownerPrefix]) {
      if (!(await erasePage(ctx, await prefix(ctx.ownerId), progress))) return true;
    }
  }
  if (ctx.env.BACKUP_BUCKET && !(await eraseStagedTranscripts(ctx, progress))) return true;
  return false;
};

// Never make unrelated dispatches wait on a child RPC or a bucket sweep. A
// crash just leaves the next alarm to pick up the durable retirement list.
const retireJob = (ctx: OwnerContext) => {
  const key = "history.retiring";
  ctx.jobs.schedule(DELETE_JOB, Date.now() + 5000, {}, { id: DELETE_JOB });
  if (ctx.db.memory?.has(key)) return;
  ctx.db.memory?.set(key, true);
  ctx.waitUntil!(
    (async () => {
      try {
        // Many batches per wake, then the 5 s wake armed above. Waking every
        // 100 ms instead reads as a runaway loop and delays the whole account.
        const until = Date.now() + 4_000;
        for (;;) {
          const progress = { progressed: false };
          const pending = await retireBatch(ctx, progress);
          // A deletion may have arrived while the sweep yielded. Preserve its job.
          if (!pending && !ctx.db.one("SELECT 1 FROM history_deletions LIMIT 1")) {
            ctx.jobs.cancel(DELETE_JOB);
            break;
          }
          if (!progress.progressed || Date.now() >= until) break;
          await scheduler.wait(20);
        }
      } catch (error) {
        console.error("history_retire_deferred", String(error));
      } finally {
        ctx.db.memory?.delete(key);
      }
    })(),
  );
};
export const historyDomain = {
  name: "history",
  migrations: [HISTORY_READER, STAGED_UPLOADS, {
    id: "history.1-ownership",
    statements: ["CREATE TABLE history_conflicts(thread_id TEXT PRIMARY KEY)"],
  }, HISTORY_PURGE_READER],
  jobs: {
    [COPY_JOB]: { run: copyJob, maxAttempts: Infinity },
    [DELETE_JOB]: {
      run: retireJob,
      maxAttempts: Infinity,
    },
    [CLI_SESSION_JOB]: {
      maxAttempts: 30,
      run: async (ctx, payload) => {
        if (!(await forgetCliSession(ctx, (payload as { conversationId: string }).conversationId))) {
          throw new Error("The chat's cloud Claude session is still busy.");
        }
      },
    },
  },
  internal: {
    "history.forgetSession": forgetSession,
  },
  purge: async (ctx) => {
    ctx.jobs.cancel(COPY_JOB);
    stopLegacyLogArchive(ctx);
    if (ctx.db.memory?.has("history.retiring") || ctx.db.memory?.has("owner.archiveWorking")) return { pending: true };
    return purgeSlice(async () => {
      const progress = { progressed: false };
      return { pending: await eraseAccountPage(ctx, progress), progressed: progress.progressed };
    });
  },
} satisfies OwnerDomain;
