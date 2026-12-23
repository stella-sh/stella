import {
  AGENT_LOG_APPEND_MAX_BODY_BYTES,
  AGENT_LOG_APPEND_MAX_RECORDS,
  AGENT_LOG_CLOUD_HOLDER,
  AGENT_LOG_HISTORY_MISSING_REASON,
  AGENT_LOG_LARGE_LIMIT,
  AGENT_LOG_MOVED_REASON,
  AGENT_LOG_READ_MAX_RECORDS,
  AGENT_LOG_RECORD_MAX_BYTES,
  agentLogCheckpointJson,
  agentLogPayloadWithin,
  agentLogRecordFits,
  type AgentLogCalls,
  type AgentLogCheckpointPayload,
  type AgentLogRecord,
} from "@stella/contracts/backend/agent-logs";
import {
  answerOwnHistory,
  historyPhraseAt,
  historyReadFromEnd,
  historyReadRange,
  historyRecordTokens,
  historySearchOptions,
  historySearchPlan,
  OWN_READ_RECORDS_MAX,
  ownHistoryRecords,
  rankHistoryMatches,
  withoutThinking,
  type HistoryRecord,
  type HistorySearchHit,
  type HistorySearchOptions,
  type OwnHistoryRow,
} from "@stella/contracts/history-search";
import { array, json, literal, number, object, optional, string } from "../args.js";
import { RpcError } from "../errors.js";
import { enforceOwnerRateLimit } from "../rate-limit.js";
import { assertHistoryWrite } from "../history-owner.js";
import type { OwnerContext, OwnerDb, OwnerDbReader, OwnerDomain } from "../registry.js";
import { sha256Hex } from "../../hash.js";
import { log } from "../../log.js";

/** Helpers' logs hold no drawn replies (those are Stella's own chat), so their text is searched as it is. */
const asWritten = (text: string): string => text;

export const AGENT_LOGS_MIGRATION = {
  id: "agent-logs.1-init",
  statements: [
    `CREATE TABLE agent_log_records (
       thread_id TEXT NOT NULL,
       seq INTEGER NOT NULL,
       record_key TEXT NOT NULL,
       conversation_id TEXT NOT NULL,
       role TEXT NOT NULL,
       payload_json TEXT NOT NULL,
       holder TEXT NOT NULL,
       created_at INTEGER NOT NULL,
       PRIMARY KEY (thread_id, seq)
     )`,
    "CREATE UNIQUE INDEX agent_log_records_key ON agent_log_records (thread_id, record_key)",
    "CREATE INDEX agent_log_records_checkpoint ON agent_log_records (thread_id, seq) WHERE role = 'checkpoint'",
    "CREATE INDEX agent_log_records_conversation ON agent_log_records (conversation_id)",
    `CREATE TABLE agent_log_holders (
       thread_id TEXT PRIMARY KEY,
       conversation_id TEXT NOT NULL,
       holder TEXT NOT NULL,
       cwd TEXT,
       updated_at INTEGER NOT NULL
     )`,
    "CREATE INDEX agent_log_holders_conversation ON agent_log_holders (conversation_id)",
  ],
};

export const AGENT_LOGS_COLD_MIGRATION = {
  id: "agent-logs.2-cold-segments",
  statements: [
    "ALTER TABLE agent_log_records ADD COLUMN segment TEXT",
    `CREATE INDEX agent_log_records_inline_created ON agent_log_records (created_at)
       WHERE segment IS NULL AND role <> 'checkpoint'`,
  ],
};

export const AGENT_LOGS_LEAN_INDEX_MIGRATION = {
  id: "agent-logs.3-drop-conversation-index",
  statements: ["DROP INDEX IF EXISTS agent_log_records_conversation"],
};

export const AGENT_LOG_ARCHIVE_JOB = "agentLogs.archive";
export const AGENT_LOG_SEGMENT_DELETE_JOB = "agentLogs.deleteSegments";
export const AGENT_LOG_ORPHAN_SWEEP_JOB = "agentLogs.sweepOrphanSegments";
const AGENT_LOG_ARCHIVE_JOB_ID = "agent-logs:archive";
const AGENT_LOG_ORPHAN_SWEEP_JOB_ID = "agent-logs:sweep-orphans";

export const AGENT_LOGS_ORPHAN_SWEEP_MIGRATION = {
  id: "agent-logs.4-sweep-orphan-segments",
  statements: [
    `INSERT OR IGNORE INTO owner_jobs (id, kind, run_at, payload, attempts)
       VALUES ('${AGENT_LOG_ORPHAN_SWEEP_JOB_ID}', '${AGENT_LOG_ORPHAN_SWEEP_JOB}', 0, '{}', 0)`,
  ],
};

export const AGENT_LOGS_HOLDER_ARCHIVE_MIGRATION = {
  id: "agent-logs.5-holder-archive-index",
  statements: [
    "ALTER TABLE agent_log_holders ADD COLUMN archive_after INTEGER",
    `UPDATE agent_log_holders SET archive_after = (
       SELECT MIN(created_at) FROM agent_log_records
        WHERE agent_log_records.thread_id = agent_log_holders.thread_id
          AND segment IS NULL AND role <> 'checkpoint'
     )`,
    `CREATE INDEX agent_log_holders_archive ON agent_log_holders (archive_after)
       WHERE archive_after IS NOT NULL`,
    "DROP INDEX IF EXISTS agent_log_records_inline_created",
  ],
};
const AGENT_LOG_INLINE_MS = 3 * 24 * 60 * 60_000;
/** The owner's database is capped at 10 GB and every write fails past it, so above this size logs leave it sooner. */
const OWNER_DATABASE_PRESSED_BYTES = 6 * 1024 * 1024 * 1024;
const AGENT_LOG_PRESSED_INLINE_MS = 6 * 60 * 60_000;
const AGENT_LOG_ARCHIVE_EVERY_MS = 6 * 60 * 60_000;
const AGENT_LOG_ARCHIVE_CONTINUE_MS = 30_000;
const AGENT_LOG_RECLAIM_KEY = "agentLogs.reclaim";
const AGENT_LOG_RECLAIM_ROWS = 2_000;
const AGENT_LOG_RECLAIM_CONTINUE_MS = 5_000;
const SEGMENT_MAX_RECORDS = 200;
const SEGMENT_MAX_BYTES = 384 * 1024;
const SEGMENTS_PER_PASS = 5;

type SegmentBody = { threadId: string; records: Array<[number, string]> };

export const agentLogsPrefix = async (ownerId: string): Promise<string> =>
  `conversations/${await sha256Hex(ownerId)}/agent-logs/v1/`;

export const gzip = async (text: string): Promise<ArrayBuffer> =>
  await new Response(
    new Blob([text]).stream().pipeThrough(new CompressionStream("gzip")),
  ).arrayBuffer();

export const gunzip = async (body: ReadableStream): Promise<string> =>
  await new Response(body.pipeThrough(new DecompressionStream("gzip"))).text();

const verifiedSegment = async (bucket: R2Bucket, key: string, body: SegmentBody): Promise<void> => {
  const text = JSON.stringify(body);
  await bucket.put(key, await gzip(text));
  const saved = await bucket.get(key);
  if (!saved || (await gunzip(saved.body)) !== text) throw new Error("Log segment readback failed; original retained");
};

const segmentKey = async (prefix: string, threadId: string, first: number, last: number): Promise<string> =>
  `${prefix}${await sha256Hex(threadId)}/${first}-${last}-${crypto.randomUUID().slice(0, 8)}.json.gz`;

const databasePressed = (ctx: OwnerContext): boolean =>
  ctx.storage.sql.databaseSize > OWNER_DATABASE_PRESSED_BYTES;

export const inlineMs = (ctx: OwnerContext): number => {
  const override = Number((ctx.env as { AGENT_LOG_INLINE_MS?: string }).AGENT_LOG_INLINE_MS);
  if (Number.isFinite(override) && override > 0) return override;
  return databasePressed(ctx) ? AGENT_LOG_PRESSED_INLINE_MS : AGENT_LOG_INLINE_MS;
};

const ARCHIVE_SCHEDULED_CACHE_KEY = "agentLogs.archiveScheduled";
/** How long the queued job is trusted to still exist: one that failed too often is dropped without clearing the cache. */
const ARCHIVE_SCHEDULED_TRUST_MS = 10 * 60_000;

const scheduleArchive = (ctx: OwnerContext, at: number): void => {
  const seenAt = ctx.db.memory?.get(ARCHIVE_SCHEDULED_CACHE_KEY);
  if (typeof seenAt === "number" && ctx.now - seenAt < ARCHIVE_SCHEDULED_TRUST_MS) return;
  const queued = ctx.db.one<{ run_at: number }>("SELECT run_at FROM owner_jobs WHERE id = ?", AGENT_LOG_ARCHIVE_JOB_ID);
  if (queued) {
    const soon = ctx.now + AGENT_LOG_ARCHIVE_CONTINUE_MS;
    if (queued.run_at > soon && databasePressed(ctx)) {
      ctx.jobs.schedule(AGENT_LOG_ARCHIVE_JOB, soon, {}, { id: AGENT_LOG_ARCHIVE_JOB_ID });
    }
    ctx.db.memory?.set(ARCHIVE_SCHEDULED_CACHE_KEY, ctx.now);
    return;
  }
  ctx.jobs.schedule(AGENT_LOG_ARCHIVE_JOB, at, {}, { id: AGENT_LOG_ARCHIVE_JOB_ID });
  ctx.db.memory?.set(ARCHIVE_SCHEDULED_CACHE_KEY, ctx.now);
};

const nextInlineCreatedAt = (db: OwnerDbReader, threadId: string): number | null =>
  db.one<{ next_at: number | null }>(
    `SELECT MIN(created_at) AS next_at FROM agent_log_records
      WHERE thread_id = ? AND segment IS NULL AND role <> 'checkpoint' AND revision IS NULL`,
    threadId,
  )?.next_at ?? null;

/**
 * Emptying a row in place leaves its page allocated and nothing fills the gap, so a moved record is written again as a
 * new short row: its old page becomes free, and later writes use it.
 */
const rewriteWithoutPayload = (segment: string, where: string): string =>
  `INSERT OR REPLACE INTO agent_log_records
     (thread_id, seq, record_key, conversation_id, role, payload_json, holder, created_at, segment, revision)
   SELECT thread_id, seq, record_key, conversation_id, role, '', holder, created_at, ${segment}, revision
     FROM agent_log_records WHERE ${where}`;

/** Frees the pages of records emptied in place before rewriting began, once per owner. Returns whether more remain. */
const reclaimEmptiedRecords = (ctx: OwnerContext): boolean => {
  const kv = ctx.storage.kv;
  let state = kv.get<{ after: number; until: number }>(AGENT_LOG_RECLAIM_KEY);
  if (!state) {
    if (!databasePressed(ctx)) return false;
    state = { after: 0, until: ctx.db.one<{ last: number | null }>("SELECT MAX(rowid) AS last FROM agent_log_records")?.last ?? 0 };
  }
  if (state.after >= state.until) return false;
  const through =
    ctx.db.one<{ last: number | null }>(
      `SELECT MAX(rowid) AS last FROM (
         SELECT rowid FROM agent_log_records WHERE rowid > ? AND rowid <= ? ORDER BY rowid LIMIT ?
       )`,
      state.after,
      state.until,
      AGENT_LOG_RECLAIM_ROWS,
    )?.last ?? state.until;
  ctx.db.run(
    rewriteWithoutPayload("segment", "rowid > ? AND rowid <= ? AND segment IS NOT NULL AND payload_json = ''"),
    state.after,
    through,
  );
  kv.put(AGENT_LOG_RECLAIM_KEY, { after: through, until: state.until });
  return through < state.until;
};

const archiveColdRecords = async (ctx: OwnerContext): Promise<void> => {
  // Reclaim, history transfer and event sealing share one per-owner scratch
  // budget. Never hold the foreground input gate while another job owns it.
  const memory = ctx.db.memory;
  const slot = "owner.archiveWorking";
  if (memory?.has(slot) || Number(memory?.get("owner.archiveCooldown") ?? 0) > Date.now()) {
    ctx.jobs.schedule(AGENT_LOG_ARCHIVE_JOB, Date.now() + 5000, {}, { id: AGENT_LOG_ARCHIVE_JOB_ID });
    return;
  }
  memory?.set(slot, true);
  try {
    await archiveLegacyPage(ctx);
  } finally {
    memory?.delete(slot);
    // A completed foreground mover can otherwise be followed immediately by
    // a second archive job in the same alarm before scratch is released.
    memory?.set("owner.archiveCooldown", Date.now() + 350);
  }
};

const archiveLegacyPage = async (ctx: OwnerContext): Promise<void> => {
  const bucket = ctx.env.CONVERSATION_ARCHIVE;
  if (!bucket) return;
  const prefix = await agentLogsPrefix(ctx.ownerId);
  const reclaiming = reclaimEmptiedRecords(ctx);
  let moved = 0;
  for (let pass = 0; pass < SEGMENTS_PER_PASS; pass += 1) {
    if (ctx.db.memory?.has("owner.archiveReadTail")) break;
    const cutoff = ctx.now - inlineMs(ctx);
    const oldest = ctx.db.one<{ thread_id: string }>(
      `SELECT thread_id FROM agent_log_holders
        WHERE archive_after IS NOT NULL AND archive_after < ?
        ORDER BY archive_after LIMIT 1`,
      cutoff,
    );
    if (!oldest) {
      if (reclaiming) break;
      ctx.db.memory?.delete(ARCHIVE_SCHEDULED_CACHE_KEY);
      // An account that goes quiet writes no log that would queue this again, so what is still too recent is waited for here.
      const next = ctx.db.one<{ next_at: number | null }>(
        "SELECT MIN(archive_after) AS next_at FROM agent_log_holders WHERE archive_after IS NOT NULL",
      )?.next_at ?? null;
      if (next !== null) {
        ctx.jobs.schedule(
          AGENT_LOG_ARCHIVE_JOB,
          Math.max(ctx.now + AGENT_LOG_ARCHIVE_EVERY_MS, next + inlineMs(ctx) + 1),
          {},
          { id: AGENT_LOG_ARCHIVE_JOB_ID },
        );
      }
      return;
    }
    const rows = ctx.storage.sql.exec<{ seq: number; payload_json: string }>(
      `SELECT seq, payload_json FROM agent_log_records
        WHERE thread_id = ? AND segment IS NULL AND role <> 'checkpoint' AND revision IS NULL AND created_at < ?
        ORDER BY seq LIMIT ?`,
      oldest.thread_id,
      cutoff,
      SEGMENT_MAX_RECORDS,
    );
    const records: Array<[number, string]> = [];
    let bytes = 0;
    for (const row of rows) {
      if (records.length && bytes + row.payload_json.length > SEGMENT_MAX_BYTES) break;
      records.push([row.seq, row.payload_json]);
      bytes += row.payload_json.length;
    }
    if (records.length === 0) {
      ctx.db.run(
        "UPDATE agent_log_holders SET archive_after = ? WHERE thread_id = ?",
        nextInlineCreatedAt(ctx.db, oldest.thread_id),
        oldest.thread_id,
      );
      continue;
    }
    const first = records[0]![0];
    const last = records[records.length - 1]![0];
    const key = await segmentKey(prefix, oldest.thread_id, first, last);
    await verifiedSegment(bucket, key, { threadId: oldest.thread_id, records });
    // Durable Object SQLite caps bound parameters at 100.
    let archived: number;
    try {
      const unchanged =
        ctx.db.one<{ count: number }>(
          `SELECT COUNT(*) AS count FROM agent_log_records
            WHERE thread_id = ? AND segment IS NULL AND role <> 'checkpoint' AND revision IS NULL AND created_at < ?
              AND seq >= ? AND seq <= ?`,
          oldest.thread_id,
          cutoff,
          first,
          last,
        )?.count === records.length;
      if (!unchanged || ctx.db.one("SELECT 1 FROM history_routes WHERE thread_id = ?", oldest.thread_id)) {
        await bucket.delete(key);
        continue;
      }
      const move = (): number => {
        ctx.db.run(
          rewriteWithoutPayload(
            "?",
            `thread_id = ? AND segment IS NULL AND role <> 'checkpoint' AND revision IS NULL AND created_at < ?
              AND seq >= ? AND seq <= ?`,
          ),
          key,
          oldest.thread_id,
          cutoff,
          first,
          last,
        );
        const count =
          ctx.db.one<{ count: number }>(
            `SELECT COUNT(*) AS count FROM agent_log_records
              WHERE thread_id = ? AND seq >= ? AND seq <= ? AND segment = ?`,
            oldest.thread_id,
            first,
            last,
            key,
          )?.count ?? 0;
        ctx.db.run(
          "UPDATE agent_log_holders SET archive_after = ? WHERE thread_id = ?",
          nextInlineCreatedAt(ctx.db, oldest.thread_id),
          oldest.thread_id,
        );
        return count;
      };
      // All or nothing: a failure here deletes the segment, so no row may point at it.
      archived = ctx.db.transaction ? ctx.db.transaction(move) : move();
    } catch (error) {
      await bucket.delete(key).catch(() => undefined);
      throw error;
    }
    moved += archived;
    if (archived === 0) await bucket.delete(key);
  }
  if (databasePressed(ctx)) {
    log("info", "agent_logs_pressed_archive", {
      moved,
      databaseBytes: ctx.storage.sql.databaseSize,
      reclaim: ctx.storage.kv.get(AGENT_LOG_RECLAIM_KEY) ?? null,
    });
  }
  ctx.jobs.schedule(
    AGENT_LOG_ARCHIVE_JOB,
    ctx.now + (reclaiming ? AGENT_LOG_RECLAIM_CONTINUE_MS : AGENT_LOG_ARCHIVE_CONTINUE_MS),
    {},
    { id: AGENT_LOG_ARCHIVE_JOB_ID },
  );
};

const ORPHAN_SWEEP_PAGE = 1_000;
const ORPHAN_MIN_AGE_MS = 60 * 60_000;

const sweepOrphanSegments = async (ctx: OwnerContext, payload: unknown): Promise<void> => {
  const bucket = ctx.env.CONVERSATION_ARCHIVE;
  if (!bucket) return;
  // Migrated threads can still reference v1 objects with no gate rows.
  if (ctx.db.one("SELECT 1 AS busy FROM history_enabled LIMIT 1")) return;
  const cursor = (payload as { cursor?: unknown } | null)?.cursor;
  const prefix = await agentLogsPrefix(ctx.ownerId);
  const listed = await bucket.list({
    prefix,
    limit: ORPHAN_SWEEP_PAGE,
    ...(typeof cursor === "string" && cursor ? { cursor } : {}),
  });
  const threads = new Map<string, string>();
  for (const { thread_id } of ctx.db.all<{ thread_id: string }>(
    "SELECT DISTINCT thread_id FROM agent_log_records WHERE segment IS NOT NULL",
  )) {
    threads.set(await sha256Hex(thread_id), thread_id);
  }
  const orphans: string[] = [];
  for (const object of listed.objects) {
    if (ctx.now - object.uploaded.getTime() < ORPHAN_MIN_AGE_MS) continue;
    const match = /^([0-9a-f]{64})\/(\d+)-\d+-[^/]+\.json\.gz$/.exec(object.key.slice(prefix.length));
    if (!match) continue;
    const threadId = threads.get(match[1]!);
    const named =
      threadId !== undefined &&
      ctx.db.one(
        "SELECT 1 AS named FROM agent_log_records WHERE thread_id = ? AND seq = ? AND segment = ?",
        threadId,
        Number(match[2]),
        object.key,
      ) !== null;
    if (!named) orphans.push(object.key);
  }
  if (orphans.length > 0 && !ctx.db.one("SELECT 1 AS busy FROM history_enabled LIMIT 1")) await bucket.delete(orphans);
  log("info", "agent_logs_orphans_swept", {
    listed: listed.objects.length,
    deleted: orphans.length,
    more: listed.truncated,
  });
  if (listed.truncated) {
    ctx.jobs.schedule(AGENT_LOG_ORPHAN_SWEEP_JOB, ctx.now, { cursor: listed.cursor }, {
      id: AGENT_LOG_ORPHAN_SWEEP_JOB_ID,
    });
  }
};

const historyMissing = (): RpcError =>
  new RpcError("INTERNAL", "Part of this agent's history is missing.", { reason: AGENT_LOG_HISTORY_MISSING_REASON });

const segmentPayloads = async (ctx: OwnerContext, threadId: string, key: string): Promise<Map<number, string>> => {
  const bucket = ctx.env.CONVERSATION_ARCHIVE;
  if (!bucket) throw new RpcError("UNAVAILABLE", "This agent's older history isn't available right now.");
  const object = await bucket.get(key.startsWith("@") && ctx.historyPrefix ? `${ctx.historyPrefix}log/${key.slice(1)}.json.gz` : key);
  if (!object) throw historyMissing();
  const body = JSON.parse(await gunzip(object.body)) as SegmentBody;
  if (body.threadId !== threadId) throw historyMissing();
  return new Map(body.records);
};

const READ_PAGE_MAX_BYTES = 2 * 1024 * 1024;

type RecordRow = {
  seq: number;
  record_key: string;
  role: string;
  payload_json: string;
  created_at: number;
  segment: string | null;
  revision?: number | null;
};

type HolderRow = { holder: string; cwd: string | null; archive_after: number | null };

const readHolder = (db: OwnerDbReader, threadId: string): HolderRow | null =>
  db.one<HolderRow>("SELECT holder, cwd, archive_after FROM agent_log_holders WHERE thread_id = ?", threadId);

export const setAgentLogHolder = (
  db: OwnerDb,
  args: { threadId: string; conversationId: string; holder: string; cwd?: string | null; archiveAfter?: number | null; now: number },
): void => {
  const previous = db.one<{ holder: string }>("SELECT holder FROM agent_log_holders WHERE thread_id = ?", args.threadId)?.holder;
  const moved = previous !== undefined && previous !== args.holder;
  const routed = moved && !db.memory?.has("history.shard") && db.one("SELECT 1 FROM history_routes WHERE thread_id = ?", args.threadId);
  if (routed) {
    db.run("UPDATE history_routes SET epoch = epoch + 1 WHERE thread_id = ?", args.threadId);
  }
  const sealedFrom = moved && !routed
    ? (db.one<{ created: number | null }>(
        "SELECT MIN(created_at) AS created FROM agent_log_records WHERE thread_id = ? AND revision IS NOT NULL AND segment IS NULL",
        args.threadId,
      )?.created ?? null)
    : null;
  if (moved && !routed) db.run("UPDATE agent_log_records SET revision = NULL WHERE thread_id = ? AND revision IS NOT NULL", args.threadId);
  db.run(
    `INSERT INTO agent_log_holders (thread_id, conversation_id, holder, cwd, updated_at, archive_after) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (thread_id) DO UPDATE SET holder = excluded.holder,
       cwd = COALESCE(excluded.cwd, agent_log_holders.cwd),
       cwd_holder = CASE WHEN excluded.holder = agent_log_holders.holder THEN agent_log_holders.cwd_holder END,
       updated_at = excluded.updated_at,
       archive_after = COALESCE(agent_log_holders.archive_after, excluded.archive_after)`,
    args.threadId,
    args.conversationId,
    args.holder,
    args.cwd ?? null,
    args.now,
    args.archiveAfter ?? null,
  );
  if (sealedFrom !== null) {
    db.run(
      "UPDATE agent_log_holders SET archive_after = ? WHERE thread_id = ? AND (archive_after IS NULL OR archive_after > ?)",
      sealedFrom,
      args.threadId,
      sealedFrom,
    );
  }
};

const lastSeq = (db: OwnerDbReader, threadId: string): number =>
  db.one<{ seq: number | null }>("SELECT MAX(seq) AS seq FROM agent_log_records WHERE thread_id = ?", threadId)?.seq ?? -1;

const seqOfKey = (db: OwnerDbReader, threadId: string, key: string): number | undefined =>
  db.one<{ seq: number }>("SELECT seq FROM agent_log_records WHERE thread_id = ? AND record_key = ?", threadId, key)?.seq;

type KeyedRow = { seq: number; role: string; revision: number | null; created_at: number };

const rowOfKey = (db: OwnerDbReader, threadId: string, key: string): KeyedRow | null =>
  db.one<KeyedRow>(
    "SELECT seq, role, revision, created_at FROM agent_log_records WHERE thread_id = ? AND record_key = ?",
    threadId,
    key,
  );

const supersedes = (row: KeyedRow, record: AppendArgs["records"][number]): boolean =>
  row.revision !== null &&
  row.role === record.role &&
  record.role !== "checkpoint" &&
  (record.revision === undefined || record.revision > row.revision);

const normalizedCheckpoint = (
  db: OwnerDbReader,
  threadId: string,
  record: { key: string; seq: number; payloadJson: string },
): string => {
  const payloadJson = record.payloadJson;
  let payload: AgentLogCheckpointPayload;
  try {
    payload = JSON.parse(payloadJson) as AgentLogCheckpointPayload;
  } catch {
    throw new RpcError("BAD_REQUEST", "A checkpoint must be JSON.");
  }
  if (typeof payload?.summary !== "string" || !payload.summary.trim()) {
    throw new RpcError("BAD_REQUEST", "A checkpoint needs its summary.");
  }
  const firstKeptSeq =
    typeof payload.firstKeptSeq === "number"
      ? payload.firstKeptSeq
      : payload.firstKeptKey === record.key
        ? record.seq + 1
        : payload.firstKeptKey
          ? seqOfKey(db, threadId, payload.firstKeptKey)
          : undefined;
  return agentLogCheckpointJson({ summary: payload.summary, ...(firstKeptSeq !== undefined ? { firstKeptSeq } : {}) });
};

type AppendArgs = AgentLogCalls["agentLogs.append"]["args"];
type AppendResult = AgentLogCalls["agentLogs.append"]["result"];

const isLarge = (record: AppendArgs["records"][number]): boolean =>
  record.role !== "checkpoint" && record.payloadJson.length > AGENT_LOG_RECORD_MAX_BYTES;

const STAGE_ATTEMPTS = 3;

const refuseMoved = (): never => {
  throw new RpcError("CONFLICT", "This agent runs somewhere else now, so this host no longer writes it.", {
    reason: AGENT_LOG_MOVED_REASON,
  });
};

const plannedSeqs = (db: OwnerDbReader, threadId: string, records: AppendArgs["records"]): Array<number | undefined> => {
  let seq = lastSeq(db, threadId);
  const fresh = new Set<string>();
  return records.map((record) => {
    if (fresh.has(record.key)) return undefined;
    fresh.add(record.key);
    const existing = rowOfKey(db, threadId, record.key);
    if (existing) return supersedes(existing, record) ? existing.seq : undefined;
    seq += 1;
    return seq;
  });
};

const replaceProvisional = (
  ctx: OwnerContext,
  threadId: string,
  row: KeyedRow,
  record: AppendArgs["records"][number],
  segment: string | undefined,
): void => {
  ctx.db.run(
    "UPDATE agent_log_records SET payload_json = ?, segment = ?, revision = ? WHERE thread_id = ? AND seq = ?",
    segment !== undefined ? "" : record.payloadJson,
    segment ?? null,
    record.revision ?? null,
    threadId,
    row.seq,
  );
  if (record.revision === undefined && segment === undefined) {
    ctx.db.run(
      "UPDATE agent_log_holders SET archive_after = ? WHERE thread_id = ? AND (archive_after IS NULL OR archive_after > ?)",
      row.created_at,
      threadId,
      row.created_at,
    );
  }
};

const commitAppend = (
  ctx: OwnerContext,
  args: AppendArgs,
  staged?: { plan: Array<number | undefined>; keys: Map<number, string> },
): AppendResult | undefined => {
  const write = (): AppendResult | undefined => {
    if (!ctx.historyPrefix && ctx.db.one("SELECT 1 FROM history_deletions WHERE thread_id = ?", args.threadId)) {
      throw new RpcError("CONFLICT", "This history was erased.");
    }
    if (!ctx.historyPrefix) assertHistoryWrite(ctx, args.threadId, args.conversationId);
    const held = readHolder(ctx.db, args.threadId);
    if (held && held.holder !== args.holder) refuseMoved();
    if (staged) {
      const plan = plannedSeqs(ctx.db, args.threadId, args.records);
      if (plan.some((seq, index) => seq !== staged.plan[index])) return undefined;
    }
    let seq = lastSeq(ctx.db, args.threadId);
    const seqs: number[] = [];
    const seenKeys = new Map<string, number>();
    let insertedInline = false;
    let holderInserted = held !== null;
    let holderArchiveSet = held !== null && held.archive_after !== null;
    for (const [index, record] of args.records.entries()) {
      const seen = seenKeys.get(record.key);
      if (seen !== undefined) {
        seqs.push(seen);
        continue;
      }
      const existing = rowOfKey(ctx.db, args.threadId, record.key);
      if (existing) {
        if (supersedes(existing, record)) {
          const segment = staged?.keys.get(index);
          if (isLarge(record) && segment === undefined) throw new RpcError("INTERNAL", "A large record wasn't stored first.");
          replaceProvisional(ctx, args.threadId, existing, record, segment);
        }
        seenKeys.set(record.key, existing.seq);
        seqs.push(existing.seq);
        continue;
      }
      seq += 1;
      const segment = staged?.keys.get(index);
      if (isLarge(record) && segment === undefined) throw new RpcError("INTERNAL", "A large record wasn't stored first.");
      const isInline = record.role !== "checkpoint" && segment === undefined && record.revision === undefined;
      if (!holderInserted) {
        setAgentLogHolder(ctx.db, {
          threadId: args.threadId,
          conversationId: args.conversationId,
          holder: args.holder,
          archiveAfter: isInline ? ctx.now : null,
          now: ctx.now,
        });
        holderInserted = true;
        if (isInline) holderArchiveSet = true;
      }
      ctx.db.run(
        `INSERT INTO agent_log_records (thread_id, seq, record_key, conversation_id, role, payload_json, holder, created_at, segment, revision)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args.threadId,
        seq,
        record.key,
        args.conversationId,
        record.role,
        segment !== undefined
          ? ""
          : record.role === "checkpoint"
            ? normalizedCheckpoint(ctx.db, args.threadId, { key: record.key, seq, payloadJson: record.payloadJson })
            : record.payloadJson,
        args.holder,
        ctx.now,
        segment ?? null,
        record.role === "checkpoint" ? null : (record.revision ?? null),
      );
      seenKeys.set(record.key, seq);
      if (isInline) insertedInline = true;
      seqs.push(seq);
    }
    if (!holderInserted) {
      setAgentLogHolder(ctx.db, {
        threadId: args.threadId,
        conversationId: args.conversationId,
        holder: args.holder,
        now: ctx.now,
      });
    } else if (insertedInline && !holderArchiveSet) {
      ctx.db.run(
        "UPDATE agent_log_holders SET archive_after = ? WHERE thread_id = ? AND archive_after IS NULL",
        ctx.now,
        args.threadId,
      );
    }
    if (args.cwd) {
      ctx.db.run(
        `UPDATE agent_log_holders SET cwd = ?, cwd_holder = holder
           WHERE thread_id = ? AND holder = ? AND (cwd IS NOT ? OR cwd_holder IS NOT holder)`,
        args.cwd,
        args.threadId,
        args.holder,
        args.cwd,
      );
    }
    return { seqs, throughSeq: seq };
  };
  return ctx.db.transaction ? ctx.db.transaction(write) : write();
};

const appendLarge = async (ctx: OwnerContext, args: AppendArgs): Promise<AppendResult> => {
  const bucket = ctx.env.CONVERSATION_ARCHIVE;
  if (!bucket) throw new RpcError("UNAVAILABLE", "Agent sync can't store a large record right now. It will retry shortly.");
  const prefix = ctx.historyPrefix ?? await agentLogsPrefix(ctx.ownerId);
  for (let attempt = 0; attempt < STAGE_ATTEMPTS; attempt += 1) {
    const held = readHolder(ctx.db, args.threadId);
    if (held && held.holder !== args.holder) refuseMoved();
    const plan = plannedSeqs(ctx.db, args.threadId, args.records);
    const keys = new Map<number, string>();
    let result: AppendResult | undefined;
    try {
      for (const [index, record] of args.records.entries()) {
        const seq = plan[index];
        if (seq === undefined || !isLarge(record)) continue;
        const key = await segmentKey(prefix, args.threadId, seq, seq);
        keys.set(index, key);
        await verifiedSegment(bucket, key, { threadId: args.threadId, records: [[seq, record.payloadJson]] });
      }
      result = commitAppend(ctx, args, { plan, keys });
    } catch (error) {
      if (keys.size > 0) await bucket.delete([...keys.values()]).catch(() => undefined);
      throw error;
    }
    if (result) {
      if (keys.size > 0) {
        log("info", "agent_log_large_records", {
          records: keys.size,
          chars: [...keys.keys()].reduce((sum, index) => sum + args.records[index]!.payloadJson.length, 0),
        });
      }
      return result;
    }
    if (keys.size > 0) await bucket.delete([...keys.values()]).catch(() => undefined);
  }
  throw new RpcError("UNAVAILABLE", "Agent sync is busy. It will retry shortly.");
};

const storable = (record: AppendArgs["records"][number]): AppendArgs["records"][number] =>
  record.role === "checkpoint" || agentLogRecordFits(record.payloadJson, AGENT_LOG_LARGE_LIMIT)
    ? record
    : { ...record, payloadJson: agentLogPayloadWithin(record.payloadJson, record.role, AGENT_LOG_LARGE_LIMIT) };

const append = async (ctx: OwnerContext, sent: AppendArgs): Promise<AppendResult> => {
  const args = { ...sent, records: sent.records.map(storable) };
  enforceOwnerRateLimit(
    ctx.db,
    ctx.now,
    "agentLogs.append",
    { count: 1_200, windowMs: 60_000 },
    "Agent sync is going too fast. It will retry shortly.",
  );
  const result = args.records.some(isLarge) ? await appendLarge(ctx, args) : commitAppend(ctx, args)!;
  if (!ctx.historyPrefix) scheduleArchive(ctx, ctx.now + Math.min(AGENT_LOG_ARCHIVE_EVERY_MS, inlineMs(ctx) + AGENT_LOG_ARCHIVE_CONTINUE_MS));
  return result;
};

const asRecord = (row: RecordRow): AgentLogRecord => ({
  seq: row.seq,
  key: row.record_key,
  role: row.role as AgentLogRecord["role"],
  payloadJson: row.payload_json,
  createdAt: row.created_at,
  ...(typeof row.revision === "number" ? { revision: row.revision } : {}),
});

type ReadArgs = AgentLogCalls["agentLogs.read"]["args"];

const PACKS_AHEAD = 4;

/** Opens the packs of `rows` a few ahead of the row being read, and holds one only until its last row. */
const packsAhead = (ctx: OwnerContext, threadId: string, rows: readonly RecordRow[]): ((row: RecordRow) => Promise<string>) => {
  const last = new Map(rows.flatMap((row) => (row.segment === null ? [] : [[row.segment, row.seq] as const])));
  const waiting = [...last.keys()];
  const open = new Map<string, Promise<Map<number, string>>>();
  return async (row) => {
    const key = row.segment!;
    while (waiting.length > 0 && (open.size < PACKS_AHEAD || !open.has(key))) {
      const next = waiting.shift()!;
      const pack = segmentPayloads(ctx, threadId, next);
      pack.catch(() => undefined);
      open.set(next, pack);
    }
    const payload = (await open.get(key)!).get(row.seq);
    if (payload === undefined) throw historyMissing();
    if (last.get(key) === row.seq) open.delete(key);
    return payload;
  };
};
const read = async (
  ctx: OwnerContext,
  args: ReadArgs,
  exact = false,
): Promise<AgentLogCalls["agentLogs.read"]["result"]> => {
  const held = readHolder(ctx.db, args.threadId);
  let after = args.afterSeq;
  let checkpoint: AgentLogCalls["agentLogs.read"]["result"]["checkpoint"];
  if (after < 0 && !exact) {
    const newest = ctx.db.one<{ seq: number; payload_json: string; segment: string | null }>(
      "SELECT seq, payload_json, segment FROM agent_log_records WHERE thread_id = ? AND role = 'checkpoint' ORDER BY seq DESC LIMIT 1",
      args.threadId,
    );
    if (newest?.segment) {
      const checkpoint = (await segmentPayloads(ctx, args.threadId, newest.segment)).get(newest.seq);
      if (checkpoint === undefined) throw historyMissing();
      newest.payload_json = checkpoint;
    }
    const payload = newest ? (JSON.parse(newest.payload_json) as AgentLogCheckpointPayload) : undefined;
    if (payload?.firstKeptSeq !== undefined) {
      after = payload.firstKeptSeq - 1;
      checkpoint = { summary: payload.summary, throughSeq: after };
    }
  }
  const limit = Math.min(args.limit ?? AGENT_LOG_READ_MAX_RECORDS, AGENT_LOG_READ_MAX_RECORDS);
  const rows = ctx.db.all<RecordRow>(
    `SELECT seq, record_key, role, payload_json, created_at, segment, revision FROM agent_log_records
      WHERE thread_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?`,
    args.threadId,
    after,
    limit + 1,
  );
  const page = rows.slice(0, limit);
  const payloadOf = packsAhead(ctx, args.threadId, page);
  const records: AgentLogRecord[] = [];
  let bytes = 0;
  for (const row of page) {
    if (row.segment !== null) row.payload_json = await payloadOf(row);
    bytes += row.payload_json.length;
    if (records.length > 0 && bytes > READ_PAGE_MAX_BYTES) break;
    records.push(asRecord(row));
  }
  return {
    records,
    complete: records.length === rows.length,
    ...(checkpoint ? { checkpoint } : {}),
    ...(held ? { holder: held.holder } : {}),
    ...(held?.cwd ? { cwd: held.cwd } : {}),
  };
};

const historyRow = (record: AgentLogRecord): OwnHistoryRow | undefined => {
  if (record.role === "checkpoint") return undefined;
  let payload: unknown;
  try {
    payload = JSON.parse(record.payloadJson);
  } catch {
    return undefined;
  }
  if (!payload || typeof payload !== "object") return undefined;
  const at = (payload as { timestamp?: unknown }).timestamp;
  return {
    seq: record.seq,
    kind: "message",
    turnId: `log:${record.seq}`,
    createdAtMs: typeof at === "number" && Number.isFinite(at) ? at : record.createdAt,
    role: record.role,
    payload: withoutThinking(payload),
  };
};

const SEARCH_PAGE = 64;
/** Packed records are listed without their text, so a page of them is long enough to keep opening packs ahead. */
const SEARCH_PACKED_PAGE = 2_048;
/** What one search may take of the account's, or the helper's, single thread. It answers with what it found and says where it stopped. */
const SEARCH_MAX_MS = 2_500;
const SEARCH_MAX_CHARS = 12 * 1024 * 1024;
const SEARCH_MAX_FOUND_CHARS = 4 * 1024 * 1024;

/** Newest first, over the whole log. Ranked as if everything looked at were in memory, but only the matches are kept. */
const searchLog = async (ctx: OwnerContext, threadId: string, text: string, options: HistorySearchOptions): Promise<HistorySearchHit[]> => {
  let plan;
  try {
    plan = historySearchPlan(text, options);
  } catch (error) {
    throw new RpcError("BAD_REQUEST", (error as Error).message);
  }
  const corpus = { documents: 0, tokens: 0, termDocuments: plan.terms.map(() => 0) };
  const found: HistoryRecord[] = [];
  const started = Date.now();
  let before = plan.beforeSeq ?? Number.MAX_SAFE_INTEGER;
  let at = 0;
  let chars = 0;
  let foundChars = 0;
  let stopped = false;
  let packed = false;
  while (!stopped) {
    const rows: RecordRow[] = ctx.db.all<RecordRow>(
      `SELECT seq, record_key, role, ${packed ? "'' AS payload_json" : "payload_json"}, created_at, segment, revision FROM agent_log_records
        WHERE thread_id = ? AND seq < ? AND role IN ('user', 'assistant') ORDER BY seq DESC LIMIT ?`,
      threadId,
      before,
      packed ? SEARCH_PACKED_PAGE : SEARCH_PAGE,
    );
    if (rows.length === 0) break;
    const inline = rows.findIndex((row) => row.segment === null);
    if (packed && inline >= 0) rows.length = inline;
    packed = inline < 0;
    if (rows.length === 0) continue;
    const payloadOf = packsAhead(ctx, threadId, rows);
    for (const row of rows) {
      if (stopped) break;
      if (row.segment !== null) row.payload_json = await payloadOf(row);
      before = row.seq;
      at = row.created_at;
      chars += row.payload_json.length;
      const own = historyRow(asRecord(row));
      const record = own && ownHistoryRecords([own], asWritten)[0];
      if (record && (plan.kinds.size === 0 || plan.kinds.has(record.kind))) {
        const { tokens } = historyRecordTokens(record.text);
        corpus.documents += 1;
        corpus.tokens += tokens.length;
        const has = plan.terms.map((phrase) => historyPhraseAt(tokens, phrase).length > 0);
        has.forEach((yes, index) => {
          if (yes) corpus.termDocuments[index]! += 1;
        });
        if (has.every(Boolean)) {
          found.push(record);
          foundChars += record.text.length;
        }
      }
      if (plan.order === "newest" && found.length === plan.limit) return rankHistoryMatches(plan, found.map(tokenized), corpus);
      stopped = chars > SEARCH_MAX_CHARS || foundChars > SEARCH_MAX_FOUND_CHARS || Date.now() - started > SEARCH_MAX_MS;
    }
    // Lets the account's other calls in, and the clock move: it stands still while nothing is awaited.
    await scheduler.wait(0);
    stopped ||= Date.now() - started > SEARCH_MAX_MS;
  }
  const hits = rankHistoryMatches(plan, found.map(tokenized), corpus);
  const older = stopped && !!ctx.db.one("SELECT 1 FROM agent_log_records WHERE thread_id = ? AND seq < ? AND role IN ('user', 'assistant') LIMIT 1", threadId, before);
  // Whoever goes on from here, or came here that way, skips these for good, so they have to know. Newest first never leaves any.
  const unshown = found.length - hits.length;
  const explain = unshown > 0 && (older || plan.beforeSeq !== undefined);
  if (!older && !explain) return hits;
  if (older) log("info", "agent_log_search_stopped", { documents: corpus.documents, chars, ms: Date.now() - started });
  const day = new Date(at).toISOString();
  const reached = older
    ? `This search looked back to ${day} and stopped there. To look further back, search again with the option beforeSeq: ${before}.`
    : "This search reached the start of the log.";
  const from = plan.beforeSeq === undefined ? "" : ` and beforeSeq: ${plan.beforeSeq}`;
  const rest = explain
    ? ` The part it looked at has ${unshown} more ${unshown === 1 ? "match" : "matches"} than shown here. To list them all, search with order: "newest"${from}, then again with beforeSeq set to the seq of the last match.`
    : "";
  // An entry like the others, so that every computer and helper that shows results also shows this.
  return [...hits, {
    seq: before,
    kind: "note",
    at: day,
    turnId: "",
    snippet: reached + rest,
    archived: false,
  }];
};
const tokenized = (record: HistoryRecord) => ({ record, ...historyRecordTokens(record.text) });
const threadHistory = async (
  ctx: OwnerContext,
  args: AgentLogCalls["agentLogs.history"]["args"],
): Promise<AgentLogCalls["agentLogs.history"]["result"]> => {
  if (args.query.op !== "read" && args.query.op !== "search") {
    throw new RpcError("BAD_REQUEST", 'A thread elsewhere answers history.search and history.read.');
  }
  if (args.query.op === "search" && (typeof args.query.text !== "string" || !args.query.text.trim())) {
    throw new RpcError("BAD_REQUEST", "history.search requires the text to look for.");
  }
  const held = readHolder(ctx.db, args.threadId);
  const back = historyReadFromEnd(args.query);
  const newest = back
    ? ctx.db
        .all<{ seq: number }>(
          "SELECT seq FROM agent_log_records WHERE thread_id = ? AND role <> 'checkpoint' ORDER BY seq DESC LIMIT ?",
          args.threadId,
          back,
        )
        .map((row) => row.seq)
    : [];
  const query = historyReadRange(args.query, newest);
  const searching = query.op === "search";
  const reading = typeof query.fromSeq === "number" && typeof query.toSeq === "number";
  let after = Math.max(-1, (query.fromSeq as number) - 1);
  const rows: OwnHistoryRow[] = [];
  while (reading && !searching) {
    const page = await read(ctx, { threadId: args.threadId, afterSeq: after }, true);
    for (const record of page.records) {
      if (record.seq > (query.toSeq as number)) break;
      const row = historyRow(record);
      if (row) rows.push(row);
    }
    const last = page.records.at(-1)?.seq;
    if (page.complete || last === undefined || last >= (query.toSeq as number) || rows.length > OWN_READ_RECORDS_MAX) break;
    after = last;
  }
  const syncedAt = ctx.db.one<{ at: number | null }>(
    "SELECT MAX(created_at) AS at FROM agent_log_records WHERE thread_id = ?",
    args.threadId,
  )?.at;
  return {
    result: searching
      ? await searchLog(ctx, args.threadId, query.text as string, historySearchOptions(query.options))
      : answerOwnHistory(rows, query, asWritten),
    ...(held ? { holder: held.holder } : {}),
    ...(typeof syncedAt === "number" ? { syncedAt } : {}),
  };
};

const threadIdArg = string({ min: 1, max: 256 });

const recordsArg = array(
  object({
    key: string({ min: 1, max: 512 }),
    role: literal("user", "assistant", "toolResult", "checkpoint"),
    payloadJson: string({ min: 2, max: AGENT_LOG_APPEND_MAX_BODY_BYTES }),
  }),
  { max: AGENT_LOG_APPEND_MAX_RECORDS },
);

const cloudAppendParser = object({
  threadId: threadIdArg,
  conversationId: string({ min: 1, max: 512 }),
  records: array(
    object({
      key: string({ min: 1, max: 512 }),
      role: literal("user", "assistant", "toolResult", "checkpoint"),
      payloadJson: string({ min: 2, max: AGENT_LOG_APPEND_MAX_BODY_BYTES }),
      revision: optional(number({ int: true, min: 1 })),
    }),
    { max: AGENT_LOG_APPEND_MAX_RECORDS },
  ),
});

const readParser = object({
  threadId: threadIdArg,
  afterSeq: number({ int: true, min: -1 }),
  limit: optional(number({ int: true, min: 1, max: AGENT_LOG_READ_MAX_RECORDS })),
});

const cloudAppend = (ctx: OwnerContext, raw: unknown) => {
  const args = cloudAppendParser(raw);
  return append(ctx, { ...args, holder: AGENT_LOG_CLOUD_HOLDER });
};

export const AGENT_LOGS_CWD_HOLDER_MIGRATION = {
  id: "agent-logs.6-cwd-holder",
  statements: ["ALTER TABLE agent_log_holders ADD COLUMN cwd_holder TEXT"],
};

export const AGENT_LOGS_PROVISIONAL_MIGRATION = {
  id: "agent-logs.7-provisional-records",
  statements: ["ALTER TABLE agent_log_records ADD COLUMN revision INTEGER"],
};

const historyParser = object({
  threadId: threadIdArg,
  query: json({ maxBytes: 16 * 1024 }),
});

const parseHistory = (raw: unknown): AgentLogCalls["agentLogs.history"]["args"] => {
  const args = historyParser(raw);
  const query = args.query;
  if (!query || typeof query !== "object" || Array.isArray(query)) throw new RpcError("BAD_REQUEST", "query must be an object.");
  return { threadId: args.threadId, query: query as Record<string, unknown> };
};

export const stopLegacyLogArchive = (ctx: OwnerContext): void => {
  ctx.jobs.cancel(AGENT_LOG_ARCHIVE_JOB_ID);
  ctx.jobs.cancel(AGENT_LOG_ORPHAN_SWEEP_JOB_ID);
  ctx.db.memory?.delete(ARCHIVE_SCHEDULED_CACHE_KEY);
  ctx.storage.kv.delete(AGENT_LOG_RECLAIM_KEY);
};

export const agentLogsDomain = {
  name: "agent-logs",
  migrations: [
    AGENT_LOGS_MIGRATION,
    AGENT_LOGS_COLD_MIGRATION,
    AGENT_LOGS_LEAN_INDEX_MIGRATION,
    AGENT_LOGS_ORPHAN_SWEEP_MIGRATION,
    AGENT_LOGS_HOLDER_ARCHIVE_MIGRATION,
    AGENT_LOGS_CWD_HOLDER_MIGRATION,
    AGENT_LOGS_PROVISIONAL_MIGRATION,
  ],
  jobs: {
    [AGENT_LOG_ARCHIVE_JOB]: { run: (ctx) => archiveColdRecords(ctx), maxAttempts: 10 },
    [AGENT_LOG_ORPHAN_SWEEP_JOB]: { run: (ctx, payload) => sweepOrphanSegments(ctx, payload) },
    [AGENT_LOG_SEGMENT_DELETE_JOB]: {
      run: async (ctx, payload) => {
        const keys = (payload as { keys?: unknown } | null)?.keys;
        const bucket = ctx.env.CONVERSATION_ARCHIVE;
        if (!bucket || !Array.isArray(keys)) return;
        const owned = await agentLogsPrefix(ctx.ownerId);
        const mine = keys.filter((key): key is string => typeof key === "string" && key.startsWith(owned));
        if (mine.length > 0) await bucket.delete(mine);
      },
    },
  },
  calls: {
    "agentLogs.append": {
      scope: "owner",
      maxBodyBytes: AGENT_LOG_APPEND_MAX_BODY_BYTES,
      parse: object({
        threadId: threadIdArg,
        conversationId: string({ min: 1, max: 512 }),
        holder: string({ min: 1, max: 600 }),
        records: recordsArg,
        cwd: optional(string({ min: 1, max: 4096 })),
      }),
      handler: (ctx, args) => {
        if (!args.holder.startsWith("device:")) throw new RpcError("BAD_REQUEST", "Only a computer writes an agent's log here.");
        return append(ctx, args);
      },
    },
    "agentLogs.read": {
      scope: "owner",
      parse: readParser,
      handler: read,
    },
    "agentLogs.history": {
      scope: "owner",
      parse: parseHistory,
      handler: threadHistory,
    },
  },
  internal: {
    "agentLogs.cloudAppend": cloudAppend,
    "agentLogs.cloudRead": (ctx, raw) => read(ctx, readParser(raw)),
    "agentLogs.cloudHistory": (ctx, raw) => threadHistory(ctx, parseHistory(raw)),
  },
  // historyDomain owns the bounded account deletion for both generations.
} satisfies OwnerDomain;
