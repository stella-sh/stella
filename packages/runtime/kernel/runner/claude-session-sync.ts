import crypto from "node:crypto";
import { existsSync, promises as fs, realpathSync } from "node:fs";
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
  claudeSessionFileAbsolutePath,
  claudeSessionProjectDir,
  claudeSessionReplyHashes,
  claudeRestoreBackupPath,
  listClaudeSessionFiles,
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
const REPLACE_MODE_MAX_BYTES = 32 * 1024 * 1024;
const RESUME_RESTORE_TIMEOUT_MS = 20_000;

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

  markRetry(row: SessionRow, error: string, nextAttemptAt: number, now: number): void {
    this.statement(
        `UPDATE claude_session_sync_sessions
            SET attempts = attempts + 1,
                last_error = ?,
                next_attempt_at = ?,
                state = CASE WHEN attempts + 1 >= ? THEN 'parked' ELSE state END,
                updated_at = ?
          WHERE thread_id = ? AND session_id = ? AND last_error IS NOT 'erased'`,
      )
      .run(
        error.slice(0, 2_000),
        nextAttemptAt,
        MAX_ATTEMPTS_BEFORE_PARK,
        now,
        row.threadId,
        row.sessionId,
      );
  }

  markLeaseLost(row: SessionRow, error: string, now: number): void {
    this.statement(
        `UPDATE claude_session_sync_sessions
            SET dirty = CASE WHEN dirty = ? THEN 0 ELSE dirty END,
                tag_dirty = CASE WHEN tag_dirty = ? THEN 0 ELSE tag_dirty END,
                attempts = 0,
                last_error = ?,
                updated_at = ?
          WHERE thread_id = ? AND session_id = ? AND last_error IS NOT 'erased'`,
      )
      .run(row.dirty, row.tagDirty, error.slice(0, 2_000), now, row.threadId, row.sessionId);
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

const fileIdAt = async (absolute: string): Promise<string | null> =>
  await fs.stat(absolute, { bigint: true }).then(fileIdOf, () => null);

const appendChunkEnd = async (
  handle: FileHandle,
  start: number,
  size: number,
): Promise<number> => {
  const window = await readRange(handle, start, Math.min(size, start + CLAUDE_SESSION_CHUNK_MAX_BYTES));
  const newline = window.lastIndexOf(0x0a);
  if (newline >= 0) return start + newline + 1;
  if (start + window.length >= size) return start;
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
    sessionId: row.sessionId,
    deviceId: options.deviceId,
    cliVersion: await claudeCliVersion(),
    engine: row.engine,
    originCwd: row.cwd,
    ...(row.journalCursor ? { journalCursor: row.journalCursor } : {}),
    ...(row.journalSeq !== null ? { journalSeq: row.journalSeq } : {}),
    ...(row.leaseEpoch !== null ? { leaseEpoch: row.leaseEpoch } : {}),
    ...(row.erasedEpoch !== null ? { erasedEpoch: row.erasedEpoch } : {}),
  });

  const uploadChunk = async (args: {
    backend: ClaudeSessionSyncBackend;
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
        path: args.path,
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
    return chain;
  };

  const syncFile = async (args: {
    backend: ClaudeSessionSyncBackend;
    row: SessionRow;
    tag: ClaudeSessionSyncTag;
    projectDir: string;
    path: string;
  }): Promise<void> => {
    const { row, path } = args;
    const absolute = claudeSessionFileAbsolutePath(args.projectDir, path);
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
      let state: FileState = repo.getFile(row.threadId, row.sessionId, path) ?? {
        generation: 1,
        ackedLength: 0,
        ackedChain: CLAUDE_SESSION_CHAIN_GENESIS,
        contentSha256: null,
        pendingEnd: null,
        fileId,
      };
      const save = () => repo.putFile(row.threadId, row.sessionId, path, state);
      if (claudeSessionFileMode(path) === "append") {
        const sent = state.ackedLength > 0 || state.pendingEnd !== null;
        const replaced = sent && state.fileId !== null && fileId !== null && state.fileId !== fileId;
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
              : await appendChunkEnd(handle, state.ackedLength, size);
          if (end <= state.ackedLength) break;
          if (state.pendingEnd !== end) {
            state = { ...state, pendingEnd: end };
            save();
          }
          const bytes = await readRange(handle, state.ackedLength, end);
          const chain = await uploadChunk({ ...args, state, bytes });
          state = { ...state, ackedLength: end, ackedChain: chain, pendingEnd: null };
          save();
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
      }
    } finally {
      await handle.close().catch(() => undefined);
    }
  };

  const syncSession = async (
    row: SessionRow,
    backend: ClaudeSessionSyncBackend,
  ): Promise<void> => {
    if (!isClaudeSessionId(row.sessionId)) {
      throw new ClaudeSessionDivergedError("The session id can't be synced.");
    }
    const workingFolder = await resolveClaudeWorkingFolder(row.cwd);
    const projectDir = claudeSessionProjectDir(row.configDir, workingFolder);
    const files = await listClaudeSessionFiles(projectDir, row.sessionId);
    if (!files.includes(`${row.sessionId}.jsonl`)) return;
    const tag = await tagOf({ ...row, cwd: workingFolder });
    for (const path of files) {
      if (outbox.stopped) return;
      await syncFile({ backend, row, tag, projectDir, path });
    }
    if (row.tagDirty > 0 && !outbox.stopped) {
      await withTimeout(backend.tag(tag));
      const supersedes = repo.olderSessions(row.threadId, row.sessionId, CLAUDE_SESSION_SUPERSEDES_MAX).filter(isClaudeSessionId);
      if (supersedes.length > 0 && backend.supersede) {
        await withTimeout(backend.supersede({ threadId: row.threadId, sessionId: row.sessionId, supersedes })).catch((error: unknown) => {
          if (isAccountFenced(error)) throw error;
          logger.warn("claude-session-sync.supersede-failed", { error: String(error) });
        });
      }
    }
  };

  // A server that can't take one session now can't take the next either. Dozens are often due together, and trying each
  // in turn kept a busy account refused; the whole queue waits instead. A session that alone keeps failing holds up
  // the others for one short wait at a time, since any success clears it.
  let refusals = 0;
  let restUntil = 0;

  const pass = async (scope: string): Promise<number | null> => {
    writeCheckpoints();
    while (!outbox.stopped) {
      const rest = restUntil - steadyNow();
      if (rest > 0) return rest;
      const backend = options.getBackend(scope);
      if (!backend || ownerScope() !== scope) return 0;
      const due = firstDue(repo.listPending(scope, 64), MAX_RETRY_MS);
      if (!due || "waitMs" in due) return due?.waitMs ?? null;
      const { row } = due;
      if (
        row.leaseEpoch !== null &&
        options.leaseSuperseded?.(row.conversationId, row.leaseEpoch) === true
      ) {
        repo.markLeaseLost(row, "The brain lease moved to a newer epoch.", Date.now());
        logger.warn("claude-session-sync.lease-lost", {
          threadId: row.threadId,
          sessionId: row.sessionId,
          leaseEpoch: row.leaseEpoch,
          by: "epoch",
        });
        continue;
      }
      try {
        await syncSession(row, backend);
        if (outbox.stopped) return null;
        refusals = 0;
        repo.markSynced(row, Date.now());
      } catch (error) {
        if (outbox.stopped) return null;
        if (isAccountFenced(error) || ownerScope() !== scope) return 0;
        const message = errorMessage(error);
        if (isStaleLease(error)) {
          repo.markLeaseLost(row, message, Date.now());
          logger.warn("claude-session-sync.lease-lost", {
            threadId: row.threadId,
            sessionId: row.sessionId,
            leaseEpoch: row.leaseEpoch,
            by: "cloud",
          });
          continue;
        }
        if (isDivergence(error)) {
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
        const delay = backoff(row.attempts + 1, BASE_RETRY_MS, MAX_RETRY_MS);
        repo.markRetry(row, message, Date.now() + delay, Date.now());
        logger.warn("claude-session-sync.retry", {
          threadId: row.threadId,
          sessionId: row.sessionId,
          attempts: row.attempts + 1,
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
    }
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
      dirty: keptLocalFiles > 0,
      record: {
        replyHashes: claudeSessionReplyHashes(mainText),
        cliVersion: manifest.cliVersion,
      },
      now: Date.now(),
    });
    if (keptLocalFiles > 0) outbox.schedule(0);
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
      outbox.resume();
    },
    wake: () => outbox.schedule(0),
    stop: () => {
      writeCheckpoints();
      outbox.stop();
    },
    pending: pendingCount,
    flush,
    flushForShutdown,
    restore,
  };
};
