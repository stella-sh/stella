import crypto from "node:crypto";
import { existsSync, promises as fs, realpathSync } from "node:fs";
import nodePath from "node:path";
import type { FileHandle } from "node:fs/promises";
import zlib from "node:zlib";
import { promisify } from "node:util";

const gunzipAsync = promisify(zlib.gunzip);
const CHUNK_DOWNLOAD_CONCURRENCY = 16;
import { BackendRequestError } from "@stella/contracts/backend/client";
import { backoff } from "@stella/contracts/backoff";
import { steadyNow } from "@stella/contracts/server-clock";
import { deliveryVerdict } from "@stella/contracts/delivery-verdict";
import {
  CLAUDE_SESSION_CHAIN_GENESIS,
  CLAUDE_SESSION_CHUNK_MAX_BYTES,
  CLAUDE_SESSION_CONFLICT_REASON,
  CLAUDE_SESSION_STALE_LEASE_REASON,
  CLAUDE_SESSION_SUPERSEDES_MAX,
  claudeSessionChainInput,
  claudeSessionFileMode,
  isClaudeSessionFilePath,
  isClaudeSessionId,
  type ClaudeSessionAppendArgs,
  type ClaudeSessionCalls,
  type ClaudeSessionEngine,
  type ClaudeSessionFileHead,
  type ClaudeSessionManifest,
  type ClaudeSessionSyncTag,
} from "@stella/contracts/backend/claude-sessions";
import { createRuntimeLogger } from "../debug.js";
import { ACCOUNT_FENCE_REASON } from "./backend-session.js";
import {
  claudeCliCanResume,
  claudeCliVersion,
  claudeConfigRoot,
  claudeSessionFileAbsolutePath,
  claudeSessionProjectDir,
  claudeSessionReplyHashes,
  claudeRestoreBackupPath,
  listClaudeSessionFiles,
  listClaudeSetAsideFiles,
  resolveClaudeWorkingFolder,
  writeFileAtomically,
} from "../integrations/claude-code-session-files.js";
import type {
  ClaudeSessionCheckpoint,
  ClaudeSessionSyncSink,
  RestoredClaudeSession,
} from "../integrations/claude-code-session-sync-sink.js";
import type { SqliteDatabase, SqliteStatement } from "@stella/node-shared/storage/shared.js";
import { forkDelayedCall, raceWithTimeoutError } from "./cloud-effect-runtime.js";
import { registerSleepHold, takeSleepCarry } from "../shared/sleep-holds.js";
import { createOutboxDrain, firstDue } from "./cloud-outbox.js";
import { resolveJwtOwnerScope } from "@stella/node-shared/shared/jwt-owner-scope.js";

const REQUEST_TIMEOUT_MS = 60_000;
const STEP_BATCH_MS = 5_000;
const CHECKPOINT_WRITE_MS = 1_000;
const SHUTDOWN_FLUSH_MS = 5_000;
const FINAL_RECHECK_MS = 1_500;
const NO_AUTH_RETRY_MS = 5_000;
const BASE_RETRY_MS = 1_000;
const MAX_RETRY_MS = 5 * 60_000;
const SERVER_REST_MAX_MS = 30_000;
const MAX_ATTEMPTS_BEFORE_PARK = 40;
const SLEEP_KEY = "claude-session-sync";
/** A sleeping runtime is woken for waiting sessions this often in a row without anything going through, further apart each time. After that they go with the next ordinary wake. */
const FRUITLESS_WAKES_MAX = 5;
const FRUITLESS_WAKE_MS = 30_000;
const REPLACE_MODE_MAX_BYTES = 32 * 1024 * 1024;
const RESUME_RESTORE_TIMEOUT_MS = 20_000;
/** How long one session is sent for while others are due. A big one goes on after them, from where it stopped. */
const SESSION_TURN_MS = 10_000;
/** After a process closed, its session's files are compared with what was sent once they have settled. */
const CLOSED_CHECK_MS = 15_000;
/**
 * Once a day every session is compared with its files, a few a minute, so neither the disk nor the account is flooded. The
 * first step comes soon after a start: the worker sleeps when it has been idle for half a minute.
 */
const CHECK_EVERY_MS = 24 * 60 * 60_000;
const CHECK_FIRST_MS = 10_000;
const CHECK_STEP_MS = 60_000;
const CHECK_STEP_SESSIONS = 40;
const CHECK_STEP_QUEUED = 4;
/** With more than this waiting, the daily check only looks after files and comes back for the rest in an hour. */
const CHECK_BUSY_PENDING = 20;
const CHECK_AGAIN_MS = 60 * 60_000;
/**
 * Claude Code deletes a session once its files haven't changed for cleanupPeriodDays (30 unless the person set it), sent
 * or not. As that day comes near, the daily check gives a session that isn't completely in the cloud yet a new date.
 */
const CLEANUP_DEFAULT_DAYS = 30;
/** How long before that. It cleans up as it starts, so a computer left off for a while must not come back too late. */
const KEEP_BEFORE_DAYS = 10;
const DAY_MS = 24 * 60 * 60_000;
const SETTLED_MS = 10 * 60_000;
const LEFT_SOME = 1;
const GONE_FROM_CLOUD = "The cloud no longer has this session.";

export type ClaudeSessionSyncBackend = {
  append(args: ClaudeSessionAppendArgs): Promise<ClaudeSessionFileHead>;
  tag(args: ClaudeSessionSyncTag): Promise<unknown>;
  supersede?(args: ClaudeSessionCalls["claudeSessions.supersede"]["args"]): Promise<unknown>;
  latest(args: ClaudeSessionCalls["claudeSessions.latest"]["args"]): Promise<ClaudeSessionManifest | null>;
  readChunk(
    args: ClaudeSessionCalls["claudeSessions.readChunk"]["args"],
  ): Promise<ClaudeSessionCalls["claudeSessions.readChunk"]["result"]>;
};

export type ClaudeSessionRestoreResult = {
  decision: "native" | "rebuild";
  reason?: "sync_behind_log" | "cli_older_than_origin";
  requestedJournalSeq?: number;
  threadId: string;
  sessionId: string;
  engine: ClaudeSessionEngine;
  conversationId: string;
  projectDir: string;
  workingFolder: string;
  files: number;
  bytes: number;
  keptLocalFiles: number;
  originDeviceId: string;
  originCwd: string;
  cliVersion: string;
  localCliVersion: string;
  cliCompatible: boolean;
  journalCursor?: string;
  journalSeq?: number;
  syncedAt: number;
};

export type ClaudeSessionSync = ClaudeSessionSyncSink & {
  resume(): void;
  wake(): void;
  stop(): void;
  pending(): number;
  flush(timeoutMs?: number): Promise<boolean>;
  flushForShutdown(): Promise<void>;
  restore(args: {
    threadId: string;
    configDir: string | null;
    cwd: string;
    atJournalSeq?: number;
  }): Promise<ClaudeSessionRestoreResult | null>;
};

type SessionRow = {
  threadId: string;
  sessionId: string;
  conversationId: string;
  engine: ClaudeSessionEngine;
  configDir: string | null;
  cwd: string;
  journalCursor: string | null;
  journalSeq: number | null;
  leaseEpoch: number | null;
  erasedEpoch: number | null;
  /** The session id its cloud copy has there since it and the copy went different ways; null while they are one. */
  forkId: string | null;
  dirty: number;
  tagDirty: number;
  attempts: number;
  nextAttemptAt: number;
};

type FileState = {
  generation: number;
  ackedLength: number;
  ackedChain: string;
  contentSha256: string | null;
  pendingEnd: number | null;
  fileId: string | null;
};

type RestoreRecord = {
  replyHashes: string[];
  cliVersion: string;
};

class SessionTurnOver extends Error {}

class ClaudeSessionDivergedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClaudeSessionDivergedError";
  }
}

const sha256Hex = (value: Uint8Array | string): string =>
  crypto.createHash("sha256").update(value).digest("hex");

const asEngine = (value: unknown): ClaudeSessionEngine =>
  value === "claude_code_local_vanilla"
    ? "claude_code_local_vanilla"
    : "claude_code_local";

const SESSION_COLUMNS = `
  thread_id AS threadId,
  session_id AS sessionId,
  conversation_id AS conversationId,
  engine,
  config_dir AS configDir,
  cwd,
  journal_cursor AS journalCursor,
  journal_seq AS journalSeq,
  lease_epoch AS leaseEpoch,
  erased_epoch AS erasedEpoch,
  fork_id AS forkId,
  dirty,
  tag_dirty AS tagDirty,
  attempts,
  next_attempt_at AS nextAttemptAt`;

class ClaudeSessionSyncRepo {
  private readonly statements = new Map<string, SqliteStatement>();

  constructor(private readonly db: SqliteDatabase) {}

  private statement(sql: string): SqliteStatement {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }

  otherThreadOwner(threadId: string, ownerScope: string): string | null {
    const row = this.statement(
        `SELECT owner_scope AS ownerScope FROM claude_session_sync_sessions
          WHERE thread_id = ? AND owner_scope <> ?
          LIMIT 1`,
      )
      .get(threadId, ownerScope) as { ownerScope: string } | undefined;
    return row?.ownerScope ?? null;
  }

  noteCheckpoint(checkpoint: ClaudeSessionCheckpoint, now: number): boolean {
    if (this.otherThreadOwner(checkpoint.threadId, checkpoint.ownerScope) !== null) return false;
    this.statement(
        `INSERT INTO claude_session_sync_sessions (
           thread_id, session_id, conversation_id, engine, config_dir, cwd,
           owner_scope, journal_cursor, journal_seq, lease_epoch, erased_epoch, state, dirty,
           tag_dirty, resume_pending, attempts, next_attempt_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 1, 1, 0, 0, ?, ?, ?)
         ON CONFLICT(thread_id, session_id) DO UPDATE SET
           conversation_id = excluded.conversation_id,
           engine = excluded.engine,
           config_dir = excluded.config_dir,
           cwd = excluded.cwd,
           owner_scope = excluded.owner_scope,
           tag_dirty = claude_session_sync_sessions.tag_dirty + (CASE
             WHEN COALESCE(excluded.journal_cursor, '') <> COALESCE(claude_session_sync_sessions.journal_cursor, '')
               OR COALESCE(excluded.journal_seq, -2) <> COALESCE(claude_session_sync_sessions.journal_seq, -2)
               OR COALESCE(excluded.lease_epoch, -2) <> COALESCE(claude_session_sync_sessions.lease_epoch, -2)
             THEN 1 ELSE 0 END),
           journal_cursor = COALESCE(excluded.journal_cursor, claude_session_sync_sessions.journal_cursor),
           journal_seq = COALESCE(excluded.journal_seq, claude_session_sync_sessions.journal_seq),
           lease_epoch = COALESCE(excluded.lease_epoch, claude_session_sync_sessions.lease_epoch),
           -- A newer run here continues this version, so it is the session again and no longer a copy kept beside it.
           fork_id = CASE
             WHEN excluded.lease_epoch > claude_session_sync_sessions.lease_epoch THEN NULL
             ELSE claude_session_sync_sessions.fork_id END,
           dirty = claude_session_sync_sessions.dirty + 1,
           next_attempt_at = CASE
             WHEN claude_session_sync_sessions.attempts = 0
             THEN MIN(claude_session_sync_sessions.next_attempt_at, excluded.next_attempt_at)
             ELSE claude_session_sync_sessions.next_attempt_at END,
           updated_at = excluded.updated_at
         WHERE claude_session_sync_sessions.owner_scope = excluded.owner_scope`,
      )
      .run(
        checkpoint.threadId,
        checkpoint.sessionId,
        checkpoint.conversationId,
        checkpoint.engine,
        checkpoint.configDir,
        checkpoint.cwd,
        checkpoint.ownerScope,
        checkpoint.journalCursor ?? null,
        checkpoint.journalSeq ?? null,
        checkpoint.leaseEpoch ?? null,
        checkpoint.erasedEpoch ?? null,
        now,
        now,
        now,
      );
    return true;
  }

  noteCheckpoints(batch: ReadonlyArray<ClaudeSessionCheckpoint>, now: number): ClaudeSessionCheckpoint[] {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const refused = batch.filter((checkpoint) => !this.noteCheckpoint(checkpoint, now));
      this.db.exec("COMMIT");
      return refused;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {}
      throw error;
    }
  }

  listPending(ownerScope: string, limit: number): SessionRow[] {
    return (
      this.statement(
          `SELECT ${SESSION_COLUMNS} FROM claude_session_sync_sessions
            WHERE owner_scope = ? AND state = 'active' AND (dirty > 0 OR tag_dirty > 0)
            ORDER BY next_attempt_at ASC, updated_at ASC
            LIMIT ?`,
        )
        .all(ownerScope, limit) as SessionRow[]
    ).map((row) => ({ ...row, engine: asEngine(row.engine) }));
  }

  /**
   * Sessions to compare with their files, in the order they were first synced. Not the ones sent just now, whose end may
   * still be written, nor those whose chat was erased. `settled` ones count as sent, or were given up on before a copy
   * could be reconciled with the cloud's; the others still wait to be sent.
   */
  listForCheck(ownerScope: string, after: number, usedBefore: number, limit: number): Array<SessionRow & { at: number; settled: number }> {
    return (
      this.statement(
          `SELECT rowid AS at, (state = 'diverged' OR (state = 'active' AND dirty = 0 AND tag_dirty = 0)) AS settled, ${SESSION_COLUMNS}
             FROM claude_session_sync_sessions
            WHERE owner_scope = ? AND rowid > ?
              AND (updated_at < ? OR dirty > 0 OR tag_dirty > 0)
              AND last_error IS NOT 'erased' AND last_error IS NOT ?
            ORDER BY rowid
            LIMIT ?`,
        )
        .all(ownerScope, after, usedBefore, GONE_FROM_CLOUD, limit) as Array<SessionRow & { at: number; settled: number }>
    ).map((row) => ({ ...row, engine: asEngine(row.engine) }));
  }

  settledSession(ownerScope: string, threadId: string, sessionId: string): SessionRow | null {
    const row = this.statement(
        `SELECT ${SESSION_COLUMNS} FROM claude_session_sync_sessions
          WHERE owner_scope = ? AND thread_id = ? AND session_id = ? AND state = 'active' AND dirty = 0 AND tag_dirty = 0`,
      )
      .get(ownerScope, threadId, sessionId) as SessionRow | undefined;
    return row ? { ...row, engine: asEngine(row.engine) } : null;
  }

  /** Queues a session whose copy isn't complete. */
  requeue(row: SessionRow, now: number): void {
    this.statement(
        `UPDATE claude_session_sync_sessions
            SET state = 'active', dirty = dirty + 1, attempts = 0, next_attempt_at = ?
          WHERE thread_id = ? AND session_id = ? AND last_error IS NOT 'erased'`,
      )
      .run(now, row.threadId, row.sessionId);
  }

  setFork(row: SessionRow, forkId: string): void {
    this.statement(
        `UPDATE claude_session_sync_sessions SET fork_id = ?, tag_dirty = tag_dirty + 1
          WHERE thread_id = ? AND session_id = ? AND last_error IS NOT 'erased'`,
      )
      .run(forkId, row.threadId, row.sessionId);
  }

  checkState(ownerScope: string): { after: number; dueAt: number } {
    const row = this.statement("SELECT value FROM meta WHERE key = ?").get(`claude_session_check:${ownerScope}`) as { value: string } | undefined;
    const [after, dueAt] = (row?.value ?? "").split(":").map(Number);
    return { after: after || 0, dueAt: dueAt || 0 };
  }

  setCheckState(ownerScope: string, after: number, dueAt: number, now: number): void {
    this.statement(
        `INSERT INTO meta (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(`claude_session_check:${ownerScope}`, `${after}:${dueAt}`, now);
  }

  olderSessions(threadId: string, sessionId: string, limit: number): string[] {
    return (
      this.statement(
          `SELECT older.session_id AS sessionId FROM claude_session_sync_sessions older
             JOIN claude_session_sync_sessions current
               ON current.thread_id = older.thread_id AND current.session_id = ?
            WHERE older.thread_id = ? AND older.session_id <> current.session_id
              AND older.created_at < current.created_at
            ORDER BY older.created_at DESC
            LIMIT ?`,
        )
        .all(sessionId, threadId, limit) as { sessionId: string }[]
    ).map((older) => older.sessionId);
  }

  countPending(): number {
    const row = this.statement(
        `SELECT COUNT(*) AS count FROM claude_session_sync_sessions
          WHERE state = 'active' AND (dirty > 0 OR tag_dirty > 0)`,
      )
      .get() as { count?: number } | undefined;
    return row?.count ?? 0;
  }

  markSynced(row: SessionRow, now: number): void {
    this.statement(
        `UPDATE claude_session_sync_sessions
            SET dirty = CASE WHEN dirty = ? THEN 0 ELSE dirty END,
                tag_dirty = CASE WHEN tag_dirty = ? THEN 0 ELSE tag_dirty END,
                attempts = 0,
                last_error = NULL,
                next_attempt_at = ?,
                updated_at = ?
          WHERE thread_id = ? AND session_id = ? AND last_error IS NOT 'erased'`,
      )
      .run(row.dirty, row.tagDirty, now, now, row.threadId, row.sessionId);
  }

  markRetry(row: SessionRow, attempts: number, error: string, nextAttemptAt: number, now: number): void {
    this.statement(
        `UPDATE claude_session_sync_sessions
            SET attempts = ?,
                last_error = ?,
                next_attempt_at = ?,
                state = CASE WHEN ? >= ? THEN 'parked' ELSE state END,
                updated_at = ?
          WHERE thread_id = ? AND session_id = ? AND last_error IS NOT 'erased'`,
      )
      .run(
        attempts,
        error.slice(0, 2_000),
        nextAttemptAt,
        attempts,
        MAX_ATTEMPTS_BEFORE_PARK,
        now,
        row.threadId,
        row.sessionId,
      );
  }

  /** Back in the queue behind those already due. Not a failed try. */
  markTurnOver(row: SessionRow, now: number): void {
    this.statement(
        `UPDATE claude_session_sync_sessions SET next_attempt_at = ?
          WHERE thread_id = ? AND session_id = ? AND last_error IS NOT 'erased'`,
      )
      .run(now, row.threadId, row.sessionId);
  }

  markParked(row: SessionRow, error: string, now: number): void {
    this.statement(
        `UPDATE claude_session_sync_sessions
            SET state = 'parked', last_error = ?, updated_at = ?
          WHERE thread_id = ? AND session_id = ? AND last_error IS NOT 'erased'`,
      )
      .run(error.slice(0, 2_000), now, row.threadId, row.sessionId);
  }

  markDiverged(row: SessionRow, error: string, now: number): void {
    this.statement(
        `UPDATE claude_session_sync_sessions
            SET state = 'diverged', last_error = ?, updated_at = ?
          WHERE thread_id = ? AND session_id = ? AND last_error IS NOT 'erased'`,
      )
      .run(error.slice(0, 2_000), now, row.threadId, row.sessionId);
  }

  forgetThread(threadId: string, now: number): void {
    this.statement(
        `UPDATE claude_session_sync_sessions
            SET state = 'diverged', resume_pending = 0, last_error = 'erased', updated_at = ?
          WHERE thread_id = ?`,
      )
      .run(now, threadId);
  }

  sessionsIn(configDir: string): { sessionId: string; cwd: string }[] {
    return this.statement(
        "SELECT session_id AS sessionId, cwd FROM claude_session_sync_sessions WHERE config_dir = ?",
      )
      .all(configDir) as { sessionId: string; cwd: string }[];
  }

  /** Also marks them unsent: an upload that already looked in the old folder found nothing, and mustn't count as done. */
  moveSessions(from: string, to: string, sessionIds: string[]): void {
    this.statement(
        `UPDATE claude_session_sync_sessions
            SET config_dir = ?, dirty = dirty + 1
          WHERE config_dir IN (?, ?) AND session_id IN (SELECT value FROM json_each(?))`,
      )
      .run(to, from, to, JSON.stringify(sessionIds));
  }

  resumeScope(ownerScope: string, now: number): void {
    this.statement(
        `UPDATE claude_session_sync_sessions
            SET state = CASE WHEN state = 'parked' THEN 'active' ELSE state END,
                attempts = CASE WHEN state = 'parked' THEN 0 ELSE attempts END,
                next_attempt_at = MIN(next_attempt_at, ?)
          WHERE owner_scope = ? AND (dirty > 0 OR tag_dirty > 0)`,
      )
      .run(now, ownerScope);
  }

  wasSent(threadId: string, sessionId: string): boolean {
    return !!this.statement(
        "SELECT 1 FROM claude_session_sync_files WHERE thread_id = ? AND session_id = ? AND acked_length > 0 LIMIT 1",
      )
      .get(threadId, sessionId);
  }

  getFile(threadId: string, sessionId: string, path: string): FileState | null {
    const row = this.statement(
        `SELECT generation, acked_length AS ackedLength, acked_chain AS ackedChain,
                content_sha256 AS contentSha256, pending_end AS pendingEnd, file_id AS fileId
           FROM claude_session_sync_files
          WHERE thread_id = ? AND session_id = ? AND path = ?`,
      )
      .get(threadId, sessionId, path) as FileState | undefined;
    return row ?? null;
  }

  putFile(threadId: string, sessionId: string, path: string, state: FileState): void {
    this.statement(
        `INSERT INTO claude_session_sync_files (
           thread_id, session_id, path, generation, acked_length, acked_chain,
           content_sha256, pending_end, file_id, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(thread_id, session_id, path) DO UPDATE SET
           generation = excluded.generation,
           acked_length = excluded.acked_length,
           acked_chain = excluded.acked_chain,
           content_sha256 = excluded.content_sha256,
           pending_end = excluded.pending_end,
           file_id = excluded.file_id,
           updated_at = excluded.updated_at`,
      )
      .run(
        threadId,
        sessionId,
        path,
        state.generation,
        state.ackedLength,
        state.ackedChain,
        state.contentSha256,
        state.pendingEnd,
        state.fileId,
        Date.now(),
      );
  }

  recordRestore(args: {
    manifest: ClaudeSessionManifest;
    ownerScope: string;
    configDir: string | null;
    cwd: string;
    dirty: boolean;
    record: RestoreRecord;
    now: number;
  }): void {
    const { manifest } = args;
    this.statement(
        `INSERT INTO claude_session_sync_sessions (
           thread_id, session_id, conversation_id, engine, config_dir, cwd,
           owner_scope, journal_cursor, journal_seq, lease_epoch, state, dirty,
           tag_dirty, resume_pending, reply_hashes_json, attempts, next_attempt_at,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, 0, 1, ?, 0, ?, ?, ?)
         ON CONFLICT(thread_id, session_id) DO UPDATE SET
           conversation_id = excluded.conversation_id,
           engine = excluded.engine,
           config_dir = excluded.config_dir,
           cwd = excluded.cwd,
           owner_scope = excluded.owner_scope,
           journal_cursor = excluded.journal_cursor,
           journal_seq = excluded.journal_seq,
           lease_epoch = excluded.lease_epoch,
           state = 'active',
           dirty = excluded.dirty,
           tag_dirty = 0,
           resume_pending = 1,
           fork_id = NULL,
           reply_hashes_json = excluded.reply_hashes_json,
           attempts = 0,
           last_error = NULL,
           next_attempt_at = excluded.next_attempt_at,
           updated_at = excluded.updated_at
         WHERE claude_session_sync_sessions.owner_scope = excluded.owner_scope`,
      )
      .run(
        manifest.threadId,
        manifest.sessionId,
        manifest.conversationId,
        manifest.engine,
        args.configDir,
        args.cwd,
        args.ownerScope,
        manifest.journalCursor ?? null,
        manifest.journalSeq ?? null,
        manifest.leaseEpoch ?? null,
        args.dirty ? 1 : 0,
        JSON.stringify(args.record),
        args.now,
        args.now,
        args.now,
      );
  }

  takeRestored(
    threadId: string,
    engine: ClaudeSessionEngine,
  ): (RestoreRecord & { sessionId: string; cwd: string }) | null {
    const row = this.statement(
        `SELECT session_id AS sessionId, cwd, reply_hashes_json AS recordJson
           FROM claude_session_sync_sessions
          WHERE thread_id = ? AND engine = ? AND resume_pending = 1
          ORDER BY updated_at DESC
          LIMIT 1`,
      )
      .get(threadId, engine) as
      | { sessionId: string; cwd: string; recordJson: string | null }
      | undefined;
    if (!row) return null;
    let record: RestoreRecord = { replyHashes: [], cliVersion: "unknown" };
    try {
      const parsed = JSON.parse(row.recordJson ?? "{}") as Partial<RestoreRecord>;
      record = {
        replyHashes: Array.isArray(parsed.replyHashes)
          ? parsed.replyHashes.filter((hash): hash is string => typeof hash === "string")
          : [],
        cliVersion: typeof parsed.cliVersion === "string" ? parsed.cliVersion : "unknown",
      };
    } catch {
      record = { replyHashes: [], cliVersion: "unknown" };
    }
    return { sessionId: row.sessionId, cwd: row.cwd, ...record };
  }

  latestLocal(
    threadId: string,
    engine: ClaudeSessionEngine,
  ): { sessionId: string; configDir: string | null; cwd: string } | null {
    const row = this.statement(
        `SELECT session_id AS sessionId, config_dir AS configDir, cwd
           FROM claude_session_sync_sessions
          WHERE thread_id = ? AND engine = ? AND state <> 'diverged'
          ORDER BY updated_at DESC
          LIMIT 1`,
      )
      .get(threadId, engine) as
      | { sessionId: string; configDir: string | null; cwd: string }
      | undefined;
    return row ?? null;
  }

  /** Marked by `forgetThread`; nothing an upload under way still writes here takes the mark off. */
  isErased(threadId: string, sessionId: string): boolean {
    return !!this.statement(
        `SELECT 1 FROM claude_session_sync_sessions
          WHERE thread_id = ? AND session_id = ? AND last_error = 'erased'`,
      )
      .get(threadId, sessionId);
  }

  localJournalSeq(threadId: string, sessionId: string): number | null {
    const row = this.statement(
        `SELECT journal_seq AS journalSeq FROM claude_session_sync_sessions
          WHERE thread_id = ? AND session_id = ?`,
      )
      .get(threadId, sessionId) as { journalSeq: number | null } | undefined;
    return row?.journalSeq ?? null;
  }

  markLocalResume(threadId: string, sessionId: string, record: RestoreRecord): void {
    this.statement(
        `UPDATE claude_session_sync_sessions
            SET resume_pending = 1, reply_hashes_json = ?, updated_at = ?
          WHERE thread_id = ? AND session_id = ?`,
      )
      .run(JSON.stringify(record), Date.now(), threadId, sessionId);
  }

  consumeRestored(threadId: string, sessionId: string): void {
    this.statement(
        `UPDATE claude_session_sync_sessions
            SET resume_pending = 0, updated_at = ?
          WHERE thread_id = ? AND session_id = ?`,
      )
      .run(Date.now(), threadId, sessionId);
  }
}

const errorMessage = (error: unknown): string =>
  error instanceof Error && error.message.trim()
    ? error.message.trim()
    : String(error);

const isDivergence = (error: unknown): boolean =>
  error instanceof ClaudeSessionDivergedError ||
  (error instanceof BackendRequestError &&
    error.reason === CLAUDE_SESSION_CONFLICT_REASON);

const isAccountFenced = (error: unknown): boolean =>
  error instanceof BackendRequestError && error.reason === ACCOUNT_FENCE_REASON;

const isStaleLease = (error: unknown): boolean =>
  error instanceof BackendRequestError &&
  error.reason === CLAUDE_SESSION_STALE_LEASE_REASON;

const withTimeout = <T>(promise: Promise<T>): Promise<T> =>
  raceWithTimeoutError(
    promise,
    REQUEST_TIMEOUT_MS,
    () => new Error("Stella's cloud did not answer the session sync within 60s."),
  );

const readRange = async (
  handle: FileHandle,
  start: number,
  end: number,
): Promise<Uint8Array> => {
  const buffer = Buffer.alloc(end - start);
  let filled = 0;
  while (filled < buffer.length) {
    const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, start + filled);
    if (bytesRead === 0) break;
    filled += bytesRead;
  }
  return buffer.subarray(0, filled);
};

const fileIdOf = (stat: { dev: bigint; ino: bigint }): string | null => (stat.ino === 0n ? null : `${stat.dev}:${stat.ino}`);

/** The inode decides: a device number can change with every start of the computer (btrfs, network and external disks). */
const sameFile = (a: string, b: string): boolean => a.slice(a.indexOf(":")) === b.slice(b.indexOf(":"));

const fileIdAt = async (absolute: string): Promise<string | null> =>
  await fs.stat(absolute, { bigint: true }).then(fileIdOf, () => null);

/** Whether all of `file` is how `other` begins. */
const isBeginningOf = async (file: string, other: string): Promise<boolean> => {
  const handles: FileHandle[] = [];
  try {
    for (const path of [file, other]) handles.push(await fs.open(path, "r"));
    const [a, b] = handles as [FileHandle, FileHandle];
    const size = (await a.stat()).size;
    if ((await b.stat()).size < size) return false;
    for (let at = 0; at < size; at += CLAUDE_SESSION_CHUNK_MAX_BYTES) {
      const end = Math.min(size, at + CLAUDE_SESSION_CHUNK_MAX_BYTES);
      if (!Buffer.from(await readRange(a, at, end)).equals(await readRange(b, at, end))) return false;
    }
    return true;
  } catch {
    return false;
  } finally {
    for (const handle of handles) await handle.close().catch(() => undefined);
  }
};

const appendChunkEnd = async (
  handle: FileHandle,
  start: number,
  size: number,
  /** Nothing has been written for a while: an end without a line break is the end, not a line half written. */
  settled: boolean,
): Promise<number> => {
  const window = await readRange(handle, start, Math.min(size, start + CLAUDE_SESSION_CHUNK_MAX_BYTES));
  const newline = window.lastIndexOf(0x0a);
  if (newline >= 0) return start + newline + 1;
  if (start + window.length >= size && !settled) return start;
  return start + window.length;
};

export const createClaudeSessionSync = (options: {
  deviceId: string;
  db: SqliteDatabase;
  getAuthToken: () => string | null;
  getBackend: (ownerScope: string) => ClaudeSessionSyncBackend | null;
  leaseSuperseded?: (conversationId: string, epoch: number) => boolean;
}): ClaudeSessionSync => {
  const logger = createRuntimeLogger("claude-session-sync");
  const repo = new ClaudeSessionSyncRepo(options.db);

  const ownerScope = (): string | null =>
    resolveJwtOwnerScope(options.getAuthToken());

  const outbox = createOutboxDrain<string>({
    account: () => {
      const scope = ownerScope();
      return scope && options.getBackend(scope) ? scope : null;
    },
    signedOutWaitMs: NO_AUTH_RETRY_MS,
    pending: () => pendingCount() > 0,
    pass: (scope) => pass(scope),
    onError: (error) => logger.error("claude-session-sync.drain-failed", { error: errorMessage(error) }),
  });

  const tagOf = async (row: SessionRow): Promise<ClaudeSessionSyncTag> => ({
    threadId: row.threadId,
    conversationId: row.conversationId,
    sessionId: row.forkId ?? row.sessionId,
    ...(row.forkId ? { supersededBy: row.sessionId } : {}),
    deviceId: options.deviceId,
    cliVersion: await claudeCliVersion(),
    engine: row.engine,
    originCwd: row.cwd,
    ...(row.journalCursor ? { journalCursor: row.journalCursor } : {}),
    ...(row.journalSeq !== null ? { journalSeq: row.journalSeq } : {}),
    ...(row.leaseEpoch !== null ? { leaseEpoch: row.leaseEpoch } : {}),
    ...(row.erasedEpoch !== null ? { erasedEpoch: row.erasedEpoch } : {}),
  });

  /** A session's files are named after its id, here and in the cloud. */
  const cloudPath = (row: SessionRow, path: string): string =>
    row.forkId ? `${row.forkId}${path.slice(row.sessionId.length)}` : path;

  const uploadChunk = async (args: {
    backend: ClaudeSessionSyncBackend;
    row: SessionRow;
    tag: ClaudeSessionSyncTag;
    path: string;
    state: FileState;
    bytes: Uint8Array;
  }): Promise<string> => {
    const sha256 = sha256Hex(args.bytes);
    const chain = sha256Hex(claudeSessionChainInput(args.state.ackedChain, sha256));
    const head = await withTimeout(
      args.backend.append({
        ...args.tag,
        path: cloudPath(args.row, args.path),
        generation: args.state.generation,
        offset: args.state.ackedLength,
        prevChain: args.state.ackedChain,
        sha256,
        chain,
        data: Buffer.from(args.bytes).toString("base64"),
      }),
    );
    if (head.chain !== chain || head.length !== args.state.ackedLength + args.bytes.length) {
      throw new ClaudeSessionDivergedError("The cloud acknowledged a different session state.");
    }
    wentThrough();
    return chain;
  };

  let turnEndsAt = 0;
  /** Whether any of the session went through on this try. If so a failure is its first, however often the line was cut before. */
  let gotThrough = false;
  /** After each piece sent: whether others have waited long enough for this session to let them go first. */
  const endTurnIfDue = (row: SessionRow): void => {
    if (steadyNow() < turnEndsAt) return;
    turnEndsAt = steadyNow() + SESSION_TURN_MS;
    const scope = ownerScope();
    const others = (scope ? repo.listPending(scope, 64) : []).filter((other) => other.threadId !== row.threadId || other.sessionId !== row.sessionId);
    const due = firstDue(others, MAX_RETRY_MS);
    if (due && "row" in due) throw new SessionTurnOver();
  };

  const syncFile = async (args: {
    backend: ClaudeSessionSyncBackend;
    row: SessionRow;
    tag: ClaudeSessionSyncTag;
    absolute: string;
    path: string;
  }): Promise<void> => {
    const { row, path, absolute } = args;
    let handle: FileHandle;
    try {
      handle = await fs.open(absolute, "r");
    } catch {
      return;
    }
    try {
      const stat = await handle.stat({ bigint: true });
      const size = Number(stat.size);
      if (size === 0) return;
      const fileId = fileIdOf(stat);
      const settled = Date.now() - Number(stat.mtimeMs) > SETTLED_MS;
      const cloudId = row.forkId ?? row.sessionId;
      let state: FileState = repo.getFile(row.threadId, cloudId, path) ?? {
        generation: 1,
        ackedLength: 0,
        ackedChain: CLAUDE_SESSION_CHAIN_GENESIS,
        contentSha256: null,
        pendingEnd: null,
        fileId,
      };
      const save = () => repo.putFile(row.threadId, cloudId, path, state);
      if (claudeSessionFileMode(path) === "append") {
        const sent = state.ackedLength > 0 || state.pendingEnd !== null;
        const replaced = sent && state.fileId !== null && fileId !== null && !sameFile(state.fileId, fileId);
        if (size < state.ackedLength || replaced) {
          state = {
            generation: state.generation + 1,
            ackedLength: 0,
            ackedChain: CLAUDE_SESSION_CHAIN_GENESIS,
            contentSha256: null,
            pendingEnd: null,
            fileId,
          };
          save();
        } else if (state.fileId !== fileId && fileId !== null) {
          state = { ...state, fileId };
          save();
        }
        while (!outbox.stopped && state.ackedLength < size) {
          const end =
            state.pendingEnd !== null &&
            state.pendingEnd > state.ackedLength &&
            state.pendingEnd <= size
              ? state.pendingEnd
              : await appendChunkEnd(handle, state.ackedLength, size, settled);
          if (end <= state.ackedLength) break;
          if (state.pendingEnd !== end) {
            state = { ...state, pendingEnd: end };
            save();
          }
          const bytes = await readRange(handle, state.ackedLength, end);
          const chain = await uploadChunk({ ...args, state, bytes });
          state = { ...state, ackedLength: end, ackedChain: chain, pendingEnd: null };
          save();
          if (end < size) endTurnIfDue(row);
        }
        return;
      }
      if (size > REPLACE_MODE_MAX_BYTES) return;
      const content = await readRange(handle, 0, size);
      const contentSha256 = sha256Hex(content);
      if (state.contentSha256 === contentSha256 && state.ackedLength === content.length) return;
      if (state.contentSha256 !== contentSha256) {
        state = {
          generation:
            state.ackedLength > 0 || state.contentSha256 !== null
              ? state.generation + 1
              : state.generation,
          ackedLength: 0,
          ackedChain: CLAUDE_SESSION_CHAIN_GENESIS,
          contentSha256,
          pendingEnd: null,
          fileId,
        };
        save();
      }
      while (!outbox.stopped && state.ackedLength < content.length) {
        const end = Math.min(content.length, state.ackedLength + CLAUDE_SESSION_CHUNK_MAX_BYTES);
        const chain = await uploadChunk({
          ...args,
          state,
          bytes: content.subarray(state.ackedLength, end),
        });
        state = { ...state, ackedLength: end, ackedChain: chain, pendingEnd: null };
        save();
        if (end < content.length) endTurnIfDue(row);
      }
    } finally {
      await handle.close().catch(() => undefined);
    }
  };

  const syncSession = async (
    row: SessionRow,
    backend: ClaudeSessionSyncBackend,
  ): Promise<void> => {
    const workingFolder = await resolveClaudeWorkingFolder(row.cwd);
    const projectDir = claudeSessionProjectDir(row.configDir, workingFolder);
    const files = await listClaudeSessionFiles(projectDir, row.sessionId);
    if (!files.includes(`${row.sessionId}.jsonl`)) return;
    const tag = await tagOf({ ...row, cwd: workingFolder });
    for (const path of files) {
      if (outbox.stopped) return;
      await syncFile({ backend, row, tag, absolute: claudeSessionFileAbsolutePath(projectDir, path), path });
    }
    if (row.tagDirty > 0 && !outbox.stopped) {
      await withTimeout(backend.tag(tag));
      const supersedes = row.forkId
        ? []
        : repo.olderSessions(row.threadId, row.sessionId, CLAUDE_SESSION_SUPERSEDES_MAX).filter(isClaudeSessionId);
      if (supersedes.length > 0 && backend.supersede) {
        await withTimeout(backend.supersede({ threadId: row.threadId, sessionId: row.sessionId, supersedes })).catch((error: unknown) => {
          if (isAccountFenced(error)) throw error;
          logger.warn("claude-session-sync.supersede-failed", { error: String(error) });
        });
      }
    }
  };

  /**
   * A file that was put aside because another version took its place (a restore, a move between account folders) can hold
   * an end that was never sent. It is kept in the cloud beside the session, under an id made from its name, so that
   * trying again meets the same copy. One that is only the beginning of today's file has nothing of its own.
   */
  const setAsideId = (sessionId: string, file: string): string => {
    const hash = sha256Hex(`${sessionId}/${nodePath.basename(file)}`);
    return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
  };

  const sendSetAside = async (row: SessionRow, backend: ClaudeSessionSyncBackend): Promise<void> => {
    const workingFolder = await resolveClaudeWorkingFolder(row.cwd);
    const projectDir = claudeSessionProjectDir(row.configDir, workingFolder);
    for (const { path, absolute } of await listClaudeSetAsideFiles(projectDir, row.sessionId)) {
      const version: SessionRow = { ...row, cwd: workingFolder, forkId: setAsideId(row.sessionId, absolute) };
      const size = await setAsideUnsent(version, path, absolute);
      if (outbox.stopped) return;
      if (size === 0) continue;
      const nothingToSend = () => repo.putFile(row.threadId, version.forkId!, path, {
        generation: 1, ackedLength: size, ackedChain: CLAUDE_SESSION_CHAIN_GENESIS, contentSha256: null, pendingEnd: null, fileId: null,
      });
      if (await isBeginningOf(absolute, claudeSessionFileAbsolutePath(projectDir, path))) {
        nothingToSend();
        continue;
      }
      // Its chat may have been erased or deleted since: then nothing of it goes back up.
      const manifest = await withTimeout(backend.latest({ threadId: row.threadId, sessionId: row.forkId ?? row.sessionId })).catch((error: unknown) => {
        if (deliveryVerdict(error) === "gone") return null;
        throw error;
      });
      if (!manifest) {
        if (repo.wasSent(row.threadId, row.forkId ?? row.sessionId)) throw new ClaudeSessionDivergedError(GONE_FROM_CLOUD);
        return;
      }
      const send = async () => await syncFile({ backend, row: version, tag: await tagOf(version), absolute, path });
      try {
        await send();
      } catch (error) {
        if (!isDivergence(error)) throw error;
        // An answer got lost: the cloud has more of this same file than was noted here.
        const held = await withTimeout(backend.latest({ threadId: row.threadId, sessionId: version.forkId! }));
        const file = held?.files.find((entry) => entry.path === cloudPath(version, path));
        if (!file || !(await localCoversCloud(absolute, file))) throw error;
        repo.putFile(row.threadId, version.forkId!, path, {
          generation: file.generation, ackedLength: file.length, ackedChain: file.chain, pendingEnd: null, fileId: await fileIdAt(absolute),
          contentSha256: claudeSessionFileMode(path) === "append" ? null : sha256Hex(await fs.readFile(absolute)),
        });
        await send();
      }
      logger.info("claude-session-sync.set-aside-sent", { threadId: row.threadId, sessionId: row.sessionId, bytes: size });
    }
  };

  /** The size of a file put aside that wasn't sent or looked at to its end yet, else 0. */
  const setAsideUnsent = async (version: SessionRow, path: string, absolute: string): Promise<number> => {
    const size = await fs.stat(absolute).then((stat) => stat.size, () => 0);
    if (claudeSessionFileMode(path) !== "append" && size > REPLACE_MODE_MAX_BYTES) return 0;
    return (repo.getFile(version.threadId, version.forkId!, path)?.ackedLength ?? 0) < size ? size : 0;
  };

  /** The files here that hold bytes that weren't sent. Sizes only: nothing is read. */
  const unsent = async (row: SessionRow): Promise<string[]> => {
    if (!isClaudeSessionId(row.sessionId)) return [];
    const missing: string[] = [];
    const projectDir = claudeSessionProjectDir(row.configDir, await resolveClaudeWorkingFolder(row.cwd));
    const files = await listClaudeSessionFiles(projectDir, row.sessionId);
    if (!files.includes(`${row.sessionId}.jsonl`)) return [];
    for (const path of files) {
      const size = await fs.stat(claudeSessionFileAbsolutePath(projectDir, path)).then((stat) => stat.size, () => 0);
      const append = claudeSessionFileMode(path) === "append";
      if (size === 0 || (!append && size > REPLACE_MODE_MAX_BYTES)) continue;
      // Only what is missing there. A file that got shorter has nothing the cloud lacks.
      if ((repo.getFile(row.threadId, row.forkId ?? row.sessionId, path)?.ackedLength ?? 0) < size) {
        missing.push(claudeSessionFileAbsolutePath(projectDir, path));
      }
    }
    for (const { path, absolute } of await listClaudeSetAsideFiles(projectDir, row.sessionId)) {
      if ((await setAsideUnsent({ ...row, forkId: setAsideId(row.sessionId, absolute) }, path, absolute)) > 0) missing.push(absolute);
    }
    // Without its main file a session isn't sent at all.
    const main = claudeSessionFileAbsolutePath(projectDir, `${row.sessionId}.jsonl`);
    return missing.length === 0 || missing.includes(main) ? missing : [main, ...missing];
  };

  /**
   * The cloud's copy isn't what was last sent from here, or a newer run took the thread over. Asks what the cloud holds and
   * compares it with the files: where its copy is the beginning of what is here, sending goes on from its end. Where the
   * two went different ways, or the session is another run's now, this version is kept beside it under an id of its own.
   * Neither is ever overwritten.
   */
  const reconcile = async (row: SessionRow, backend: ClaudeSessionSyncBackend, taken: boolean): Promise<"resend" | "sent" | "gone"> => {
    const cloudId = row.forkId ?? row.sessionId;
    const manifest = await withTimeout(backend.latest({ threadId: row.threadId, sessionId: cloudId })).catch((error: unknown) => {
      if (deliveryVerdict(error) === "gone") return null;
      throw error;
    });
    // It held this session before and doesn't now: its chat was erased or deleted, and nothing of it goes back up, under
    // no other id either. A session taken over before any of it was sent isn't there either; that one is still to be kept.
    if (!manifest && (!taken || repo.wasSent(row.threadId, cloudId))) return "gone";
    const projectDir = claudeSessionProjectDir(row.configDir, await resolveClaudeWorkingFolder(row.cwd));
    const known = new Map((manifest?.files ?? []).map((file) => [file.path, file]));
    const found: Array<{ path: string; state: FileState }> = [];
    let differs = false;
    let missing = false;
    for (const path of await listClaudeSessionFiles(projectDir, row.sessionId)) {
      const absolute = claudeSessionFileAbsolutePath(projectDir, path);
      const size = await fs.stat(absolute).then((stat) => stat.size, () => 0);
      if (size === 0) continue;
      const cloud = known.get(cloudPath(row, path));
      if (!cloud) {
        missing = true;
        continue;
      }
      const append = claudeSessionFileMode(path) === "append";
      if (!append && size > REPLACE_MODE_MAX_BYTES) continue;
      const base = { generation: cloud.generation, pendingEnd: null, fileId: await fileIdAt(absolute) };
      if (await localCoversCloud(absolute, cloud)) {
        const contentSha256 = append ? null : sha256Hex(await fs.readFile(absolute));
        found.push({ path, state: { ...base, ackedLength: cloud.length, ackedChain: cloud.chain, contentSha256 } });
        missing ||= size > cloud.length;
        continue;
      }
      if (append && manifest && size < cloud.length && (await cloudCoversLocal(backend, manifest, absolute, size, cloud))) {
        // The cloud has all of this and more: nothing to send. Should this file grow after all, the two differ.
        found.push({ path, state: { ...base, ackedLength: size, ackedChain: cloud.chain, contentSha256: null } });
        continue;
      }
      const sent = repo.getFile(row.threadId, cloudId, path);
      // A small file that is replaced as a whole: the cloud still has the version sent from here, and takes the next.
      if (!append && sent?.generation === cloud.generation && sent.ackedChain === cloud.chain) {
        missing = true;
        continue;
      }
      differs = true;
    }
    if (differs || (taken && missing)) {
      repo.setFork(row, crypto.randomUUID());
      return "resend";
    }
    for (const { path, state } of found) repo.putFile(row.threadId, cloudId, path, state);
    return missing || !taken ? "resend" : "sent";
  };

  const deliver = async (row: SessionRow, backend: ClaudeSessionSyncBackend): Promise<"sent" | "resend"> => {
    if (!isClaudeSessionId(row.sessionId)) throw new ClaudeSessionDivergedError("The session id can't be synced.");
    // A newer run owns the thread: what is still missing here must not go into the session it may be continuing.
    let taken = row.forkId === null && row.leaseEpoch !== null &&
      options.leaseSuperseded?.(row.conversationId, row.leaseEpoch) === true;
    if (!taken) {
      try {
        await syncSession(row, backend);
        await sendSetAside(row, backend);
        return "sent";
      } catch (error) {
        if (error instanceof ClaudeSessionDivergedError && error.message === GONE_FROM_CLOUD) throw error;
        taken = isStaleLease(error);
        if (!taken && !isDivergence(error)) throw error;
      }
    }
    const outcome = await reconcile(row, backend, taken);
    logger.info("claude-session-sync.reconciled", { threadId: row.threadId, sessionId: row.sessionId, by: taken ? "lease" : "copy", outcome });
    if (outcome === "gone") throw new ClaudeSessionDivergedError(GONE_FROM_CLOUD);
    if (outcome === "sent") await sendSetAside(row, backend);
    return outcome;
  };

  // A server that can't take one session now can't take the next either. Dozens are often due together, and trying each
  // in turn kept a busy account refused; the whole queue waits instead. A session that alone keeps failing holds up
  // the others for one short wait at a time, since any success clears it.
  let refusals = 0;
  let restUntil = 0;
  let sending = false;
  let stalled = false;
  // Whatever the reason nothing goes through (no connection, an expired sign-in, a server that rests), each wake counts
  // until something does. The count goes along with the runtime's sleep, but only while a session waits.
  let fruitlessWakes = ((takeSleepCarry(SLEEP_KEY) as { fruitlessWakes?: number } | undefined)?.fruitlessWakes ?? 0) + 1;
  let releaseSleepHold: (() => void) | null = null;
  const wentThrough = (): void => {
    gotThrough = true;
    stalled = false;
    fruitlessWakes = 0;
  };
  /** When a waiting session is due, or null while none waits. */
  const nextDueIn = (): number | null => {
    const scope = ownerScope();
    if (!scope) return null;
    try {
      const due = firstDue(repo.listPending(scope, 64), MAX_RETRY_MS);
      return due && ("waitMs" in due ? due.waitMs : 0);
    } catch {
      return null;
    }
  };
  // An idle runtime goes to sleep within a minute, which would leave the rest of a big session for some later wake. An
  // update doesn't wait: the new runtime goes on from the last piece that arrived.
  const holdSleep = (): void => {
    releaseSleepHold ??= registerSleepHold({
      key: SLEEP_KEY,
      blocker: (purpose) => (purpose === "sleep" && sending && !stalled ? "session-copies" : null),
      carry: () => (nextDueIn() === null ? undefined : { fruitlessWakes }),
      wakeAt: () => {
        const dueIn = nextDueIn();
        if (outbox.stopped || dueIn === null || fruitlessWakes > FRUITLESS_WAKES_MAX) return null;
        const apart = fruitlessWakes > 0 ? backoff(fruitlessWakes, FRUITLESS_WAKE_MS, MAX_RETRY_MS) : 0;
        return Date.now() + Math.max(dueIn, restUntil - steadyNow(), apart);
      },
    });
  };

  const pass = async (scope: string): Promise<number | null> => {
    sending = true;
    try {
      return await sendDue(scope);
    } finally {
      sending = false;
    }
  };

  const sendDue = async (scope: string): Promise<number | null> => {
    writeCheckpoints();
    while (!outbox.stopped) {
      const rest = restUntil - steadyNow();
      if (rest > 0) return rest;
      const backend = options.getBackend(scope);
      if (!backend || ownerScope() !== scope) return 0;
      const due = firstDue(repo.listPending(scope, 64), MAX_RETRY_MS);
      if (!due || "waitMs" in due) return due?.waitMs ?? null;
      const { row } = due;
      turnEndsAt = steadyNow() + SESSION_TURN_MS;
      gotThrough = false;
      try {
        const outcome = await deliver(row, backend);
        if (outbox.stopped) return null;
        refusals = 0;
        if (outcome === "sent") {
          wentThrough();
          repo.markSynced(row, Date.now());
        } else repo.markRetry(row, row.attempts + 1, "Compared with the cloud's copy.", Date.now() + backoff(row.attempts + 1, BASE_RETRY_MS, MAX_RETRY_MS), Date.now());
      } catch (error) {
        if (outbox.stopped) return null;
        if (isAccountFenced(error) || ownerScope() !== scope) return 0;
        if (error instanceof SessionTurnOver) {
          refusals = 0;
          repo.markTurnOver(row, Date.now());
          continue;
        }
        stalled = true;
        const message = errorMessage(error);
        if (error instanceof ClaudeSessionDivergedError) {
          repo.markDiverged(row, message, Date.now());
          logger.warn("claude-session-sync.diverged", {
            threadId: row.threadId,
            sessionId: row.sessionId,
            error: message,
          });
          continue;
        }
        if (error instanceof BackendRequestError && deliveryVerdict(error) === "refused") {
          repo.markParked(row, message, Date.now());
          logger.warn("claude-session-sync.refused", {
            threadId: row.threadId,
            sessionId: row.sessionId,
            code: error.code,
            error: message,
          });
          continue;
        }
        const attempts = gotThrough ? 1 : row.attempts + 1;
        const delay = backoff(attempts, BASE_RETRY_MS, MAX_RETRY_MS);
        repo.markRetry(row, attempts, message, Date.now() + delay, Date.now());
        logger.warn("claude-session-sync.retry", {
          threadId: row.threadId,
          sessionId: row.sessionId,
          attempts,
          error: message,
        });
        if (error instanceof BackendRequestError && error.retryable) {
          refusals += 1;
          restUntil = steadyNow() + backoff(refusals, BASE_RETRY_MS, SERVER_REST_MAX_MS);
        }
      }
    }
    return null;
  };

  const movedSessions = new Map<string, { from: string; to: string }>();
  // Nothing here awaits, so no upload sees a session between its two places.
  const moveSessions: ClaudeSessionSyncSink["moveSessions"] = ({ from, to, move, sessionId }) => {
    const isIn = (configDir: string, session: { sessionId: string; cwd: string }): boolean => {
      let workingFolder = session.cwd;
      try {
        workingFolder = realpathSync(workingFolder);
      } catch {}
      return existsSync(claudeSessionFileAbsolutePath(claudeSessionProjectDir(configDir, workingFolder), `${session.sessionId}.jsonl`));
    };
    const sessions: { sessionId: string; cwd: string }[] = [];
    try {
      writeCheckpoints();
      // A resume that didn't wait for its old process already noted the new folder.
      const wanted = (session: { sessionId: string }) => sessionId === undefined || session.sessionId === sessionId;
      sessions.push(...repo.sessionsIn(from).filter(wanted), ...repo.sessionsIn(to).filter((session) => wanted(session) && isIn(from, session)));
    } catch (error) {
      logger.warn("claude-session-sync.move-failed", { error: errorMessage(error) });
    }
    move();
    try {
      const moved = sessions.filter((session) => !isIn(from, session) && isIn(to, session));
      if (moved.length === 0) return;
      repo.moveSessions(from, to, moved.map((session) => session.sessionId));
      for (const session of moved) movedSessions.set(session.sessionId, { from, to });
      outbox.schedule(0);
      logger.info("claude-session-sync.moved", { sessions: moved.length });
    } catch (error) {
      logger.warn("claude-session-sync.move-failed", { error: errorMessage(error) });
    }
  };

  const unwritten = new Map<string, ClaudeSessionCheckpoint>();
  let cancelWrite: (() => void) | null = null;
  const writeCheckpoints = (): void => {
    cancelWrite?.();
    cancelWrite = null;
    if (unwritten.size === 0) return;
    const batch = [...unwritten.values()];
    unwritten.clear();
    try {
      for (const refused of repo.noteCheckpoints(batch, Date.now())) {
        logger.warn("claude-session-sync.other-account-thread", {
          threadId: refused.threadId,
          sessionId: refused.sessionId,
        });
      }
    } catch (error) {
      logger.warn("claude-session-sync.note-failed", { error: errorMessage(error), sessions: batch.length });
    }
  };

  const noteCheckpoint = (noted: ClaudeSessionCheckpoint, recheck = false): void => {
    if (outbox.stopped || !noted.ownerScope || !isClaudeSessionId(noted.sessionId)) return;
    const moved = movedSessions.get(noted.sessionId);
    const checkpoint = moved && moved.from === noted.configDir ? { ...noted, configDir: moved.to } : noted;
    unwritten.set(
      `${checkpoint.ownerScope}\u0000${checkpoint.threadId}\u0000${checkpoint.sessionId}`,
      checkpoint,
    );
    if (checkpoint.final || recheck) writeCheckpoints();
    else cancelWrite ??= forkDelayedCall(CHECKPOINT_WRITE_MS, writeCheckpoints);
    outbox.schedule(checkpoint.final || recheck ? 0 : STEP_BATCH_MS);
    if (checkpoint.final) {
      forkDelayedCall(FINAL_RECHECK_MS, () =>
        noteCheckpoint({ ...checkpoint, final: false }, true),
      );
      checkClosed(checkpoint);
    }
  };

  // Claude Code can still write to a session after its last checkpoint: lines it adds as it exits, or a cut step put right.
  const closed = new Map<string, () => void>();
  const checkClosed = ({ ownerScope: scope, threadId, sessionId }: ClaudeSessionCheckpoint): void => {
    const key = `${threadId}\u0000${sessionId}`;
    closed.get(key)?.();
    closed.set(key, forkDelayedCall(CLOSED_CHECK_MS, () => {
      closed.delete(key);
      if (outbox.stopped || ownerScope() !== scope) return;
      const row = repo.settledSession(scope, threadId, sessionId);
      if (row) void queueUnsent(row).catch(checkFailed);
    }));
  };
  const checkFailed = (error: unknown): void => logger.warn("claude-session-sync.check-failed", { error: errorMessage(error) });

  const queueUnsent = async (row: SessionRow): Promise<boolean> => {
    if ((await unsent(row)).length === 0 || outbox.stopped) return false;
    requeue(row);
    return true;
  };
  const requeue = (row: SessionRow): void => {
    repo.requeue(row, Date.now());
    logger.info("claude-session-sync.unsent-found", { threadId: row.threadId, sessionId: row.sessionId });
    outbox.schedule(0);
  };
  // Only as the day comes near: a file's date also orders the person's own list of sessions in Claude Code.
  const keepFromCleanup = async (configDir: string | null, files: string[], now: number): Promise<void> => {
    const settings = await fs.readFile(nodePath.join(claudeConfigRoot(configDir), "settings.json"), "utf8")
      .then((text) => JSON.parse(text) as { cleanupPeriodDays?: unknown } | null, () => null).catch(() => null);
    const days = typeof settings?.cleanupPeriodDays === "number" && settings.cleanupPeriodDays > 0 ? settings.cleanupPeriodDays : CLEANUP_DEFAULT_DAYS;
    const after = (days - Math.min(KEEP_BEFORE_DAYS, days / 2)) * DAY_MS;
    for (const file of files) {
      const stat = await fs.stat(file).catch(() => null);
      // Not quite now: a file changed in the last minutes counts as still being written.
      if (stat && now - stat.mtimeMs > after) await fs.utimes(file, stat.atime, new Date(now - 2 * SETTLED_MS)).catch(() => undefined);
    }
  };

  /** The daily check, a step a minute. Its place is kept, so it goes on where it was after a sleep or a restart. */
  let cancelCheck: (() => void) | null = null;
  const scheduleCheck = (delayMs: number): void => {
    cancelCheck?.();
    cancelCheck = forkDelayedCall(delayMs, () => {
      void checkStep().catch(checkFailed).finally(() => {
        if (!outbox.stopped) scheduleCheck(CHECK_STEP_MS);
      });
    });
  };
  const checkStep = async (): Promise<void> => {
    const scope = ownerScope();
    const now = Date.now();
    if (outbox.stopped || !scope || !options.getBackend(scope)) return;
    const { after, dueAt } = repo.checkState(scope);
    // While a round is under way, dueAt says whether it had to leave sessions for the next one.
    if (after === 0 && now < dueAt && dueAt - now <= CHECK_EVERY_MS) return;
    const busy = pendingCount() > CHECK_BUSY_PENDING;
    const rows = repo.listForCheck(scope, after, now - SETTLED_MS, CHECK_STEP_SESSIONS);
    let left = after > 0 && dueAt === LEFT_SOME;
    let queued = 0;
    let at = 0;
    for (const row of rows) {
      if (outbox.stopped || ownerScope() !== scope) return;
      at = row.at;
      const missing = await unsent(row);
      if (missing.length === 0) continue;
      await keepFromCleanup(row.configDir, missing, now);
      if (!row.settled) continue;
      if (busy) {
        left = true;
        continue;
      }
      requeue(row);
      queued += 1;
      if (queued >= CHECK_STEP_QUEUED) break;
    }
    const done = rows.length < CHECK_STEP_SESSIONS && at === (rows.at(-1)?.at ?? 0);
    if (done) repo.setCheckState(scope, 0, now + (left ? CHECK_AGAIN_MS : CHECK_EVERY_MS), now);
    else repo.setCheckState(scope, at, left ? LEFT_SOME : 0, now);
  };

  const fetchChunkBytes = async (
    backend: ClaudeSessionSyncBackend,
    manifest: ClaudeSessionManifest,
    file: ClaudeSessionManifest["files"][number],
    chunk: ClaudeSessionManifest["files"][number]["chunks"][number],
  ): Promise<Uint8Array> => {
    if (chunk.url) {
      try {
        const response = await withTimeout(fetch(chunk.url));
        if (response.ok) {
          const raw = new Uint8Array(await response.arrayBuffer());
          const enc = chunk.encoding ?? response.headers.get("x-stella-chunk-encoding");
          const bytes = enc === "gzip" ? new Uint8Array(await gunzipAsync(raw)) : raw;
          const sha256 = sha256Hex(bytes);
          if (sha256 === chunk.sha256 && bytes.length === chunk.length) {
            return bytes;
          }
          throw new Error(`Session file ${file.path} failed its integrity check.`);
        }
      } catch (error) {
        if (error instanceof Error && error.message.includes("integrity check")) throw error;
        // Fall back to DO readChunk if direct URL expired or unavailable.
      }
    }
    const read = await withTimeout(
      backend.readChunk({
        threadId: manifest.threadId,
        sessionId: manifest.sessionId,
        path: file.path,
        generation: file.generation,
        index: chunk.index,
      }),
    );
    const bytes = new Uint8Array(Buffer.from(read.data, "base64"));
    const sha256 = sha256Hex(bytes);
    if (sha256 !== chunk.sha256 || bytes.length !== chunk.length) {
      throw new Error(`Session file ${file.path} failed its integrity check.`);
    }
    return bytes;
  };

  const downloadFilesParallel = async (
    backend: ClaudeSessionSyncBackend,
    manifest: ClaudeSessionManifest,
    filesToFetch: ClaudeSessionManifest["files"],
  ): Promise<Map<string, Uint8Array>> => {
    type Task = {
      file: ClaudeSessionManifest["files"][number];
      chunkIdx: number;
      chunk: ClaudeSessionManifest["files"][number]["chunks"][number];
    };
    const fileParts = new Map<string, Uint8Array[]>();
    const tasks: Task[] = [];
    for (const file of filesToFetch) {
      let expectedOffset = 0;
      for (let i = 0; i < file.chunks.length; i += 1) {
        const chunk = file.chunks[i]!;
        if (chunk.offset !== expectedOffset) {
          throw new Error(`Session file ${file.path} has a gap at ${expectedOffset}.`);
        }
        expectedOffset += chunk.length;
        tasks.push({ file, chunkIdx: i, chunk });
      }
      fileParts.set(file.path, new Array<Uint8Array>(file.chunks.length));
    }

    let cursor = 0;
    const worker = async () => {
      while (cursor < tasks.length) {
        const idx = cursor++;
        const task = tasks[idx]!;
        const bytes = await fetchChunkBytes(backend, manifest, task.file, task.chunk);
        fileParts.get(task.file.path)![task.chunkIdx] = bytes;
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(CHUNK_DOWNLOAD_CONCURRENCY, tasks.length) }, worker),
    );

    const assembled = new Map<string, Uint8Array>();
    for (const file of filesToFetch) {
      const parts = fileParts.get(file.path)!;
      let chain = CLAUDE_SESSION_CHAIN_GENESIS;
      let offset = 0;
      for (let i = 0; i < file.chunks.length; i += 1) {
        const chunk = file.chunks[i]!;
        const bytes = parts[i]!;
        chain = sha256Hex(claudeSessionChainInput(chain, chunk.sha256));
        if (chain !== chunk.chain) {
          throw new Error(`Session file ${file.path} broke its hash chain.`);
        }
        offset += bytes.length;
      }
      if (offset !== file.length || chain !== file.chain) {
        throw new Error(`Session file ${file.path} is incomplete in the cloud.`);
      }
      assembled.set(file.path, new Uint8Array(Buffer.concat(parts)));
    }
    return assembled;
  };

  const localCoversCloud = async (
    absolute: string,
    file: ClaudeSessionManifest["files"][number],
  ): Promise<boolean> => {
    let handle: FileHandle;
    try {
      handle = await fs.open(absolute, "r");
    } catch {
      return false;
    }
    try {
      if ((await handle.stat()).size < file.length) return false;
      for (const chunk of file.chunks) {
        const bytes = await readRange(handle, chunk.offset, chunk.offset + chunk.length);
        if (sha256Hex(bytes) !== chunk.sha256) return false;
      }
      return true;
    } finally {
      await handle.close().catch(() => undefined);
    }
  };

  /** Whether a shorter file here is the beginning of the cloud's copy. */
  const cloudCoversLocal = async (
    backend: ClaudeSessionSyncBackend,
    manifest: ClaudeSessionManifest,
    absolute: string,
    size: number,
    file: ClaudeSessionManifest["files"][number],
  ): Promise<boolean> => {
    const local = await fs.readFile(absolute);
    if (local.length !== size) return false;
    for (const chunk of file.chunks) {
      if (chunk.offset >= size) return true;
      const here = local.subarray(chunk.offset, chunk.offset + chunk.length);
      const same = here.length === chunk.length
        ? sha256Hex(here) === chunk.sha256
        : here.equals((await fetchChunkBytes(backend, manifest, file, chunk)).subarray(0, here.length));
      if (!same) return false;
    }
    return true;
  };

  const restore: ClaudeSessionSync["restore"] = async (args) => {
    const scope = ownerScope();
    const backend = scope ? options.getBackend(scope) : null;
    if (!scope || !backend) {
      throw new Error("Sign in to Stella to restore a Claude Code session.");
    }
    if (repo.otherThreadOwner(args.threadId, scope) !== null) {
      throw new Error("This Claude Code session belongs to another Stella account on this computer.");
    }
    const manifest = await withTimeout(
      backend.latest({ threadId: args.threadId, includeChunkUrls: true }),
    );
    if (!manifest) return null;
    if (!isClaudeSessionId(manifest.sessionId)) {
      throw new Error("The synced session id is malformed.");
    }
    if (repo.isErased(manifest.threadId, manifest.sessionId)) return null;
    const mainPath = `${manifest.sessionId}.jsonl`;
    const files = manifest.files.filter((file) =>
      isClaudeSessionFilePath(manifest.sessionId, file.path),
    );
    if (!files.some((file) => file.path === mainPath)) {
      throw new Error("The synced session has no transcript yet.");
    }
    await fs.mkdir(args.cwd, { recursive: true });
    const workingFolder = await resolveClaudeWorkingFolder(args.cwd);
    const projectDir = claudeSessionProjectDir(args.configDir, workingFolder);
    const localCliVersion = await claudeCliVersion();
    const mainFile = files.find((file) => file.path === mainPath)!;
    const localSeq = repo.localJournalSeq(manifest.threadId, manifest.sessionId);
    const coveredSeq =
      localSeq !== null &&
      (await localCoversCloud(
        claudeSessionFileAbsolutePath(projectDir, mainPath),
        mainFile,
      ))
        ? Math.max(localSeq, manifest.journalSeq ?? localSeq)
        : manifest.journalSeq;
    const behindReason: ClaudeSessionRestoreResult["reason"] =
      args.atJournalSeq !== undefined &&
      (coveredSeq === undefined || coveredSeq < args.atJournalSeq)
        ? "sync_behind_log"
        : !claudeCliCanResume(localCliVersion, manifest.cliVersion)
          ? "cli_older_than_origin"
          : undefined;
    const summary = {
      threadId: manifest.threadId,
      sessionId: manifest.sessionId,
      engine: manifest.engine,
      conversationId: manifest.conversationId,
      projectDir,
      workingFolder,
      originDeviceId: manifest.deviceId,
      originCwd: manifest.originCwd,
      cliVersion: manifest.cliVersion,
      localCliVersion,
      cliCompatible: claudeCliCanResume(localCliVersion, manifest.cliVersion),
      ...(manifest.journalCursor ? { journalCursor: manifest.journalCursor } : {}),
      ...(coveredSeq !== undefined ? { journalSeq: coveredSeq } : {}),
      ...(args.atJournalSeq !== undefined ? { requestedJournalSeq: args.atJournalSeq } : {}),
      syncedAt: manifest.updatedAt,
    };
    if (behindReason) {
      repo.consumeRestored(manifest.threadId, manifest.sessionId);
      logger.warn("claude-session-sync.restore-rebuild", {
        threadId: manifest.threadId,
        reason: behindReason,
        journalSeq: coveredSeq ?? null,
        requestedJournalSeq: args.atJournalSeq ?? null,
      });
      return {
        decision: "rebuild",
        reason: behindReason,
        ...summary,
        files: 0,
        bytes: 0,
        keptLocalFiles: 0,
      };
    }
    const ordered = [
      ...files.filter((file) => file.path !== mainPath),
      ...files.filter((file) => file.path === mainPath),
    ];
    let bytes = 0;
    let keptLocalFiles = 0;
    let mainText = "";
    let setAside = false;
    const seeded: Array<{ path: string; state: FileState }> = [];
    const filesToDownload: ClaudeSessionManifest["files"] = [];
    const keptFiles = new Set<string>();
    for (const file of ordered) {
      const absolute = claudeSessionFileAbsolutePath(projectDir, file.path);
      const mode = claudeSessionFileMode(file.path);
      if (mode === "append" && (await localCoversCloud(absolute, file))) {
        keptFiles.add(file.path);
        keptLocalFiles += 1;
        if (file.path === mainPath) mainText = await fs.readFile(absolute, "utf8");
        seeded.push({
          path: file.path,
          state: {
            generation: file.generation,
            ackedLength: file.length,
            ackedChain: file.chain,
            contentSha256: null,
            pendingEnd: null,
            fileId: await fileIdAt(absolute),
          },
        });
      } else {
        filesToDownload.push(file);
      }
    }
    const downloaded =
      filesToDownload.length > 0
        ? await downloadFilesParallel(backend, manifest, filesToDownload)
        : new Map<string, Uint8Array>();
    for (const file of ordered) {
      if (keptFiles.has(file.path)) continue;
      const absolute = claudeSessionFileAbsolutePath(projectDir, file.path);
      const mode = claudeSessionFileMode(file.path);
      const content = downloaded.get(file.path)!;
      try {
        await fs.rename(absolute, claudeRestoreBackupPath(absolute, Date.now()));
        setAside = true;
      } catch {}
      await writeFileAtomically(absolute, content);
      bytes += content.length;
      if (file.path === mainPath) mainText = Buffer.from(content).toString("utf8");
      seeded.push({
        path: file.path,
        state: {
          generation: file.generation,
          ackedLength: file.length,
          ackedChain: file.chain,
          contentSha256: mode === "replace" ? sha256Hex(content) : null,
          pendingEnd: null,
          fileId: await fileIdAt(absolute),
        },
      });
    }
    if (repo.otherThreadOwner(manifest.threadId, scope) !== null) {
      throw new Error("This Claude Code session belongs to another Stella account on this computer.");
    }
    for (const entry of seeded) {
      repo.putFile(manifest.threadId, manifest.sessionId, entry.path, entry.state);
    }
    repo.recordRestore({
      manifest,
      ownerScope: scope,
      configDir: args.configDir,
      cwd: workingFolder,
      dirty: keptLocalFiles > 0 || setAside,
      record: {
        replyHashes: claudeSessionReplyHashes(mainText),
        cliVersion: manifest.cliVersion,
      },
      now: Date.now(),
    });
    if (keptLocalFiles > 0 || setAside) outbox.schedule(0);
    logger.info("claude-session-sync.restored", {
      threadId: manifest.threadId,
      sessionId: manifest.sessionId,
      files: ordered.length,
      bytes,
      keptLocalFiles,
    });
    return {
      decision: "native",
      ...summary,
      files: ordered.length,
      bytes,
      keptLocalFiles,
    };
  };

  const takeRestored: ClaudeSessionSyncSink["takeRestored"] = (args) => {
    let record: ReturnType<ClaudeSessionSyncRepo["takeRestored"]>;
    try {
      record = repo.takeRestored(args.threadId, args.engine);
    } catch {
      return null;
    }
    if (!record) return null;
    const restored: RestoredClaudeSession = {
      threadId: args.threadId,
      sessionId: record.sessionId,
      engine: args.engine,
      cwd: record.cwd,
      cliVersion: record.cliVersion,
      replyHashes: new Set(record.replyHashes),
    };
    return restored;
  };

  const restoreForResume: ClaudeSessionSyncSink["restoreForResume"] = async (
    args,
  ) => {
    try {
      const result = await raceWithTimeoutError(
        restore(args),
        RESUME_RESTORE_TIMEOUT_MS,
        () => new Error("Restoring the synced Claude Code session timed out."),
      );
      return result ? result.decision : "none";
    } catch (error) {
      logger.warn("claude-session-sync.resume-restore-failed", {
        threadId: args.threadId,
        error: errorMessage(error),
      });
      return "none";
    }
  };

  const prepareLocalResume: ClaudeSessionSyncSink["prepareLocalResume"] = async (
    args,
  ) => {
    try {
      const local = repo.latestLocal(args.threadId, args.engine);
      if (!local || (local.configDir ?? null) !== (args.configDir ?? null)) {
        return false;
      }
      const workingFolder = await resolveClaudeWorkingFolder(args.cwd);
      if (local.cwd !== workingFolder) return false;
      const transcript = await fs.readFile(
        claudeSessionFileAbsolutePath(
          claudeSessionProjectDir(local.configDir, workingFolder),
          `${local.sessionId}.jsonl`,
        ),
        "utf8",
      );
      repo.markLocalResume(args.threadId, local.sessionId, {
        replyHashes: claudeSessionReplyHashes(transcript),
        cliVersion: await claudeCliVersion(),
      });
      return true;
    } catch {
      return false;
    }
  };

  const pendingCount = (): number => {
    writeCheckpoints();
    try {
      return repo.countPending();
    } catch {
      return 0;
    }
  };

  const flush: ClaudeSessionSync["flush"] = async (timeoutMs = 60_000) => {
    const deadline = performance.now() + timeoutMs;
    for (;;) {
      await outbox.drain().catch(() => undefined);
      if (pendingCount() === 0) return true;
      if (performance.now() >= deadline) return false;
      await new Promise<void>((resolve) => {
        forkDelayedCall(250, resolve);
      });
    }
  };

  const flushForShutdown = async (): Promise<void> => {
    const scope = ownerScope();
    if (outbox.stopped || !scope || !options.getBackend(scope) || pendingCount() === 0) return;
    const flushed = await flush(SHUTDOWN_FLUSH_MS);
    if (!flushed) {
      logger.warn("claude-session-sync.shutdown-flush-incomplete", { pending: pendingCount() });
    }
  };

  return {
    accountScope: ownerScope,
    noteCheckpoint: (checkpoint) => noteCheckpoint(checkpoint),
    takeRestored,
    restoreForResume,
    prepareLocalResume,
    moveSessions,
    forgetThread: (threadId) => {
      writeCheckpoints();
      repo.forgetThread(threadId, Date.now());
    },
    consumeRestored: ({ threadId, sessionId }) => {
      try {
        repo.consumeRestored(threadId, sessionId);
      } catch (error) {
        logger.warn("claude-session-sync.consume-failed", { error: errorMessage(error) });
      }
    },
    resume: () => {
      const scope = ownerScope();
      if (scope) {
        try {
          repo.resumeScope(scope, Date.now());
        } catch {}
      }
      restUntil = 0;
      holdSleep();
      outbox.resume();
      scheduleCheck(CHECK_FIRST_MS);
    },
    wake: () => outbox.schedule(0),
    stop: () => {
      writeCheckpoints();
      outbox.stop();
      releaseSleepHold?.();
      releaseSleepHold = null;
      cancelCheck?.();
      for (const cancel of closed.values()) cancel();
      closed.clear();
    },
    pending: pendingCount,
    flush,
    flushForShutdown,
    restore,
  };
};
