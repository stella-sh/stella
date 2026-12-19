import { JOB_STEP_MS } from "./job-pace.js";
import { parseSessionKey } from "../claude-session-key.js";
import { historyStore, isMade, newStoreName, noteMade, retireStore } from "./store-home.js";
import { wakeHistorySource } from './dormant-threads.js';
import { scanningHistory, ownsHistory, sourceHome, quarantineHistory } from "./history-owner.js";
import { readOwnerState } from "./domains/account.js";
import { PAUSED_MS, sourceHeld, stageMoving } from "./storage-stages.js";
import {
  fingerprint,
  historyKeys,
  historyTables,
  historyPrefix,
  matchKey,
  threadSummary,
  type HistoryEntry,
  type HistoryRow,
  type HistoryTable,
} from "./history-format.js";
import type { Migration, OwnerContext, OwnerDb, OwnerJobs, SqlValue } from "./registry.js";

export const COPY_JOB = "history.copy";
const COPYING = "owner.archiveWorking";
export const handoffKey = (id: string) => `history.handoff:${id}`;
export const inflightKey = (id: string) => `history.writers:${id}`;

// Capture just keys, and only for the helper currently being moved. Reading
// their latest value (or absence) also handles reset, archive writes, preview
// replacement and move sealing. A change during readback gets a later id.
const editTriggers = historyTables.flatMap((table) =>
  ["INSERT", "UPDATE", "DELETE"].map((action) => {
    const ref = action === "DELETE" ? "OLD" : "NEW";
    return `CREATE TRIGGER history_${table}_${action} AFTER ${action} ON ${table}
    WHEN EXISTS (SELECT 1 FROM history_copy WHERE thread_id = ${ref}.thread_id AND position <> 'overflow')
    BEGIN INSERT INTO history_edits (kind, row_key) VALUES
      ('${table}', json_array(${historyKeys[table].map((k) => `${ref}.${k}`).join(", ")})); END`;
  }),
);

export const HISTORY_READER: Migration = {
  id: "history.1-routes",
  statements: [
    `CREATE TABLE history_enabled (id INTEGER PRIMARY KEY CHECK (id = 1))`,
    `CREATE TABLE history_routes (
      thread_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, incarnation TEXT NOT NULL,
      epoch INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 0,
      entries INTEGER NOT NULL DEFAULT 0, synced_at INTEGER, tool TEXT, since INTEGER,
      legacy INTEGER NOT NULL DEFAULT 0)`,
    `CREATE INDEX history_by_conversation ON history_routes(conversation_id)`,
    `CREATE TABLE history_copy (
      id INTEGER PRIMARY KEY CHECK (id = 1), thread_id TEXT NOT NULL, incarnation TEXT NOT NULL,
      position TEXT NOT NULL, ticket INTEGER NOT NULL DEFAULT 0)`,
    `CREATE TABLE history_edits (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, row_key TEXT NOT NULL)`,
    `CREATE TABLE history_deletions (incarnation TEXT PRIMARY KEY, thread_id TEXT NOT NULL, legacy INTEGER NOT NULL)`,
    "CREATE INDEX history_deletions_thread ON history_deletions(thread_id)",
    // A parked rollback reader may see unbounded edits to the same helper.
    // On overflow stop journalling. The source is still authoritative; the
    // writer must retire this incomplete child before restarting from scratch.
    `CREATE TRIGGER history_backlog AFTER INSERT ON history_edits WHEN NEW.id >= 4096
      BEGIN UPDATE history_copy SET position='overflow' WHERE id=1; END`,
    ...editTriggers,
  ],
};

const ROWS = 96;
const BYTES = 144 * 1024;
const CLEANUP_ROWS = 512;
/** A row limit alone isn't a byte limit: 512 large rows can be 128 MiB.
 * Iterate lengths in SQLite (not JS payloads), and submit one small id list.
 * Always permit the first row even when a legacy record alone exceeds quota. */
export const reclaimHistoryPage = (
  ctx: OwnerContext,
  table: HistoryTable | "agent_log_holders",
  threadId?: string,
  legacy?: { conversation: string; segments: Set<string> },
): number => {
  const where = threadId === undefined ? "" : " WHERE thread_id = ?";
  const cost =
    table === "agent_log_records"
      ? "length(cast(payload_json as blob))+length(cast(record_key as blob))+length(cast(holder as blob))+COALESCE(length(segment),0)+length(conversation_id)+256"
      : table === "claude_session_chunks"
        ? "length(object_key)+length(cast(path as blob))+640"
        : table === "claude_sessions"
          ? "length(cast(origin_cwd as blob))+2048"
          : "2048";
  const ids: number[] = [];
  let bytes = 0;
  for (const row of ctx.storage.sql.exec<{ id: number; size: number; segment?: string; conversation_id?: string }>(
    `SELECT rowid AS id,${legacy ? "segment,conversation_id," : ""}${cost}+length(cast(thread_id as blob)) AS size FROM ${table}${where} LIMIT ?`,
    ...(threadId === undefined ? [] : [threadId]),
    CLEANUP_ROWS,
  )) {
    if (legacy && row.conversation_id !== legacy.conversation) return -1;
    if (ids.length && bytes + row.size > 1024 * 1024) break;
    ids.push(row.id);
    if (row.segment) legacy?.segments.add(row.segment);
    bytes += row.size;
  }
  if (ids.length) ctx.db.run(`DELETE FROM ${table} WHERE rowid IN (SELECT value FROM json_each(?))`, JSON.stringify(ids));
  return ids.length;
};
type Copy = { thread_id: string; incarnation: string; position: string; ticket: number };
type Cursor = { table: number; key?: SqlValue[] };
export const copying = (db: OwnerDb) => db.one<Copy>("SELECT * FROM history_copy WHERE id = 1");
const clear = (db: OwnerDb) => {
  db.run("DELETE FROM history_copy");
  db.run("DELETE FROM history_edits");
};
const abortCopy = (db: OwnerDb, threadId: string): string | undefined => {
  const copy = copying(db);
  if (copy?.thread_id !== threadId) return;
  clear(db);
  return copy.incarnation;
};

export const DELETE_JOB = "history.retire";
// This is an outbox, not a job payload. It survives conversation purge, reset
// and removal of every source row, including the route and in-progress copy.
export const retireHistory = (db: OwnerDb, jobs: OwnerJobs, threadId: string, legacy = false): void => {
  const route = db.one<{ incarnation: string; legacy: number }>(
    "SELECT incarnation, legacy FROM history_routes WHERE thread_id=?", threadId,
  );
  const id = route?.incarnation ?? abortCopy(db, threadId);
  if (!id && !legacy) return;
  db.run(
    "INSERT OR IGNORE INTO history_deletions(incarnation, thread_id, legacy) VALUES(?, ?, ?)",
    id ?? `legacy:${crypto.randomUUID()}`,
    threadId,
    route?.legacy ?? 1,
  );
  db.run("DELETE FROM history_routes WHERE thread_id = ?", threadId);
  jobs.schedule(DELETE_JOB, 0, {}, { id: DELETE_JOB });
};

/** Remove the authority first, before any deletion I/O. A reincarnation
 * cannot inherit the route, the import cursor or a deleter's R2 prefix. */
export const deleteThreadHistory = (db: OwnerDb, jobs: OwnerJobs, threadId: string): void => {
  retireHistory(db, jobs, threadId, true);
  // Bulk source tables are drained by the outbox. They are no longer visible
  // and can be millions of rows even when the conversation is tiny.
  db.run("DELETE FROM agent_log_holders WHERE thread_id = ?", threadId);
};

const HELD_AFTER = "history.heldAfter";
const HELD_SKIPS = 512;

// A live route with remaining rows is the durable cleanup cursor. Never
// reclaim an old page before *all* pages and intervening edits were verified.
const nextSource = async (ctx: OwnerContext): Promise<Copy | "cleanup" | "busy" | null> => {
  const db = ctx.db;
  // While the stage holds its old rows, step over each helper already moved. The place is kept in memory only: a
  // restart walks the list once more. Nothing adds rows behind it, since new writes go to a helper's own history.
  const held = sourceHeld(db, "history");
  let skips = 0;
  for (const table of historyTables) {
    const place = `${HELD_AFTER}:${table}`;
    const after = () => (held ? String(db.memory?.get(place) ?? "") : "");
    let row: { thread_id: string } | null | undefined;
    for (;;) {
      row = db.one<{ thread_id: string }>(`SELECT thread_id FROM ${table} WHERE thread_id > ? ORDER BY thread_id LIMIT 1`, after());
      if (!held || !row || !db.one("SELECT 1 FROM history_routes WHERE thread_id = ?", row.thread_id)) break;
      db.memory?.set(place, row.thread_id);
      if (++skips >= HELD_SKIPS) return "cleanup";
    }
    if (!row) continue;
    const threadId = row.thread_id;
    if (
      db.one("SELECT 1 FROM history_routes WHERE thread_id = ?", threadId) ||
      db.one("SELECT 1 FROM history_deletions WHERE legacy = 1 AND thread_id = ?", threadId)
    ) {
      reclaimHistoryPage(ctx, table, threadId);
      return "cleanup";
    }
    const helper = table !== "agent_log_records" ? parseSessionKey(threadId)?.helper : undefined;
    for (const id of helper ? [threadId, helper] : [threadId]) {
      if (db.one("SELECT 1 FROM agent_threads WHERE thread_id=?", id)) continue;
      if (id === helper && db.one("SELECT 1 FROM agent_log_holders WHERE thread_id=?", id)) continue;
      const woke = await wakeHistorySource(ctx, id);
      if (woke || !readOwnerState(db).writable || copying(db) ||
          db.one("SELECT 1 FROM history_routes WHERE thread_id=?", threadId) ||
          db.one("SELECT 1 FROM history_deletions WHERE thread_id=?", threadId) ||
          !db.one(`SELECT 1 FROM ${table} WHERE thread_id=? LIMIT 1`, threadId)) return "busy";
    }
    // Earlier releases removed the directory but left Claude data behind.
    // A durable tombstone and a proven key authorize the same bounded drain
    // as a fresh purge, without republishing the erased conversation.
    if (table !== "agent_log_records") {
      const { conversation } = sourceHome(db, threadId);
      if (conversation && db.one("SELECT 1 FROM conversations WHERE conversation_id=? AND deleted_at IS NOT NULL", conversation) &&
          !db.one("SELECT 1 FROM claude_sessions WHERE thread_id=? LIMIT 1 OFFSET 4096", threadId) &&
          !db.one("SELECT 1 FROM agent_log_records WHERE thread_id=? LIMIT 1", threadId) && ownsHistory(db, threadId, conversation)) {
        ctx.storage.transactionSync(() => deleteThreadHistory(db, ctx.jobs, threadId));
        return "cleanup";
      }
    }
    db.run(
      "INSERT INTO history_copy(id, thread_id, incarnation, position) VALUES (1, ?, ?, ?)",
      threadId,
      newStoreName(db),
      JSON.stringify({ table: 0 }),
    );
    return copying(db);
  }
  return null;
};

const snapshot = (ctx: OwnerContext, threadId: string, cursor: Cursor): HistoryEntry[] => {
  const page: HistoryEntry[] = [];
  let bytes = 0;
  while (cursor.table < historyTables.length) {
    const table = historyTables[cursor.table]!;
    const keys = historyKeys[table];
    const columns = keys.join(",");
    // sql-binds: at most four historyKeys columns plus thread id and limit.
    const where = cursor.key ? ` AND (${columns}) > (${keys.map(() => "?").join(",")})` : "";
    for (const row of ctx.storage.sql.exec(
      `SELECT * FROM ${table} WHERE thread_id = ?${where} ORDER BY ${columns} LIMIT ?`,
      threadId,
      ...(cursor.key ?? []),
      ROWS - page.length,
    )) {
      cursor.key = keys.map((k) => row[k]!);
      page.push({ table, key: cursor.key, row });
      bytes += typeof row.payload_json === "string" ? row.payload_json.length : 1024;
      if (bytes >= BYTES || page.length >= ROWS) return page;
    }
    cursor.table++;
    delete cursor.key;
  }
  return page;
};

const delta = (db: OwnerDb, threadId: string): { page: HistoryEntry[]; through: number } => {
  const page: HistoryEntry[] = [];
  let through = 0;
  let bytes = 0;
  const seen = new Set<string>();
  for (const edit of db.all<{ id: number; kind: HistoryTable; row_key: string }>(
    "SELECT * FROM history_edits ORDER BY id LIMIT ?",
    ROWS,
  )) {
    through = edit.id;
    const tag = `${edit.kind}:${edit.row_key}`;
    if (seen.has(tag)) continue;
    seen.add(tag);
    const key = JSON.parse(edit.row_key) as SqlValue[];
    const row = db.one<HistoryRow>(`SELECT * FROM ${edit.kind} WHERE ${matchKey(edit.kind)}`, threadId, ...key);
    page.push({ table: edit.kind, key, row });
    bytes += typeof row?.payload_json === "string" ? row.payload_json.length : 1024;
    if (bytes >= BYTES) break;
  }
  return { page, through };
};

const cutover = (ctx: OwnerContext, copy: Copy): void => {
  const { db } = ctx;
  const id = copy.thread_id;
  const summary = threadSummary(db, id);
  const home = sourceHome(db, id);
  const conversation = home.conversation;
  if (home.disputed) quarantineHistory(db, id, conversation);
  if (conversation && db.one("SELECT 1 FROM conversations WHERE conversation_id=? AND deleted_at IS NOT NULL", conversation) &&
      !db.one("SELECT 1 FROM history_conflicts WHERE thread_id=?", id)) {
    ctx.storage.transactionSync(() => deleteThreadHistory(db, ctx.jobs, id));
    return;
  }
  ctx.storage.transactionSync(() => {
    db.run(
      `INSERT INTO history_routes (thread_id, conversation_id, incarnation, entries, synced_at, tool, since, legacy)
      VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
      id,
      conversation ?? "",
      copy.incarnation,
      summary.entries,
      summary.syncedAt,
      summary.tool,
      summary.since,
    );
    db.run("UPDATE agent_log_holders SET archive_after = NULL WHERE thread_id = ?", id);
    clear(db);
  });
};

/** One bounded slice. A corrupt read, interrupted RPC or worker reset leaves
 * the source authoritative and the old cursor in place. */
export const moveHistoryPage = async (ctx: OwnerContext): Promise<"done" | "busy" | "cleanup" | "switched" | number> => {
  if (!stageMoving(ctx.db, "history") || !readOwnerState(ctx.db).writable || scanningHistory(ctx.db)) return "busy";
  const copy = copying(ctx.db) ?? await nextSource(ctx);
  if (!copy) return "done";
  if (typeof copy === "string") return copy;
  if (copying(ctx.db)?.incarnation !== copy.incarnation || !readOwnerState(ctx.db).writable || scanningHistory(ctx.db)) return "busy";
  const threadId = copy.thread_id;
  if (copy.position === "overflow") {
    await retireStore(ctx, "history", copy.incarnation);
    // A partially imported child already has verified packs. Its address
    // is also our durable collection cursor. Do not lose it on restart or
    // sweep the authoritative legacy prefixes while retiring this copy.
    const bucket = ctx.env.CONVERSATION_ARCHIVE;
    if (!bucket) throw new Error("History archive unavailable during copy restart");
    const prefix = await historyPrefix({ ownerId: ctx.ownerId, threadId, incarnation: copy.incarnation });
    const page = await bucket.list({ prefix, limit: 512 });
    if (page.objects.length) await bucket.delete(page.objects.map(({ key }) => key));
    if (!page.truncated && copying(ctx.db)?.incarnation === copy.incarnation) {
      ctx.storage.transactionSync(() => clear(ctx.db));
    }
    return "cleanup";
  }
  const cursor = JSON.parse(copy.position) as Cursor;
  const rows = snapshot(ctx, threadId, cursor);
  const { page, through } = rows.length ? { page: rows, through: 0 } : delta(ctx.db, threadId);
  if (page.length === 0) {
    // An asynchronous legacy append may still be staging a large record.
    if (ctx.db.memory?.get(inflightKey(threadId))) return "busy";
    cutover(ctx, copy);
    return "switched";
  }
  // Record legacy disagreements while the row still exists. Copying is safe;
  // no later conversation purge may take the chosen route as proof of title.
  const home = sourceHome(ctx.db, threadId);
  if (home.disputed || page.some(({ row }) => row?.conversation_id !== undefined && row.conversation_id !== home.conversation)) {
    quarantineHistory(ctx.db, threadId, home.conversation);
    for (const tag of new Set(page.map(({ row }) => row?.conversation_id))) {
      if (typeof tag === "string" && tag !== home.conversation) quarantineHistory(ctx.db, threadId, tag);
    }
  }
  // A busy thread may never go silent between an R2 round trip and the
  // next alarm page. Give its *last* delta one short handoff window. Only
  // writes to this thread wait; reads and every other helper keep running.
  // A timeout just goes through the old write path and produces another edit.
  const memory = ctx.db.memory;
  const handoff = through > 0 && !ctx.db.one("SELECT 1 FROM history_edits WHERE id > ? LIMIT 1", through);
  let release: (() => void) | undefined;
  const key = handoffKey(threadId);
  if (handoff && memory) {
    memory.set(
      key,
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
  }
  try {
    const ticket = copy.ticket + 1;
    ctx.db.run("UPDATE history_copy SET ticket = ? WHERE id = 1", ticket);
    const stub = historyStore(ctx, copy.incarnation);
    const [expected, actual] = await Promise.all([
      fingerprint(page),
      stub.importPage({ ownerId: ctx.ownerId, threadId, incarnation: copy.incarnation, made: isMade(ctx.db, copy.incarnation) }, ticket, page),
    ]);
    const current = copying(ctx.db);
    if (current?.incarnation !== copy.incarnation || current.ticket !== ticket || current.position === "overflow") return "busy";
    if (actual !== expected) throw new Error("History readback mismatch; original retained");
    ctx.storage.transactionSync(() => {
      noteMade(ctx.db, copy.incarnation);
      ctx.db.run("UPDATE history_copy SET position = ? WHERE id = 1", JSON.stringify(cursor));
      if (through) ctx.db.run("DELETE FROM history_edits WHERE id <= ?", through);
    });
    if (
      handoff &&
      readOwnerState(ctx.db).writable &&
      !scanningHistory(ctx.db) &&
      !memory?.get(inflightKey(threadId)) &&
      !ctx.db.one("SELECT 1 FROM history_edits LIMIT 1")
    ) {
      cutover(ctx, copy);
      return "switched";
    }
    return page.length;
  } finally {
    if (release) {
      memory?.delete(key);
      release();
    }
  }
};

// Do not await storage I/O in the owner's serialized dispatch/job drain.
// Schedule the next alarm *first*; it doubles as a durable crash watchdog.
export const copyJob = (ctx: OwnerContext): void => {
  if (!ctx.db.one("SELECT 1 FROM history_enabled") || readOwnerState(ctx.db).purge) return;
  if (!stageMoving(ctx.db, "history")) {
    ctx.jobs.schedule(COPY_JOB, Date.now() + PAUSED_MS, {}, { id: COPY_JOB });
    return;
  }
  ctx.jobs.schedule(COPY_JOB, Date.now() + 5_000, {}, { id: COPY_JOB });
  if (ctx.db.memory?.has(COPYING) || Number(ctx.db.memory?.get("owner.archiveCooldown") ?? 0) > Date.now()) {
    ctx.jobs.schedule(COPY_JOB, Date.now() + JOB_STEP_MS, {}, { id: COPY_JOB });
    return;
  }
  ctx.db.memory?.set(COPYING, true);
  const work = async () => {
    const start = Date.now();
    let copied = 0,
      switched = 0;
    try {
      for (let pass = 0; pass < 24 && Date.now() - start < 4_000; pass++) {
        if (ctx.db.memory?.has("owner.archiveReadTail")) break;
        const result = await moveHistoryPage(ctx);
        if (result === "done") {
          ctx.jobs.cancel(COPY_JOB);
          break;
        }
        if (result === "busy") break;
        if (result === "switched") switched++;
        if (typeof result === "number") copied += result;
        // Force an input window between write-heavy pages. Awaiting only
        // worker-local promises does not release the SQLite input gate.
        // Leave a real foreground input window even when the Worker and R2
        // are colocated. The page count and wall budget are both ceilings.
        if (result !== "switched") await scheduler.wait(20);
      }
    } catch (error) {
      console.error("history_copy_deferred", String(error));
    } finally {
      ctx.db.memory?.delete(COPYING);
      ctx.db.memory?.set("owner.archiveCooldown", Date.now() + 350);
      console.log(
        JSON.stringify({
          event: "history_copy",
          copied,
          switched,
          ms: Date.now() - start,
          bytes: ctx.storage.sql.databaseSize,
        }),
      );
    }
  };
  ctx.waitUntil!(work());
};
