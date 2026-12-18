import { parseSessionKey } from "../claude-session-key.js";
import { readOwnerState } from "./owner-state.js";
import { releasingStub } from "../rpc-release.js";
import { AGENT_LOG_SEGMENT_DELETE_JOB } from "./domains/agent-logs.js";
import { deleteThreadHistory, reclaimHistoryPage } from "./history-copy.js";
import { historyKeys, historyTables, type HistoryRow } from "./history-format.js";
import { quarantineHistory, sourceHome } from "./history-owner.js";
import type { Migration, OwnerContext, OwnerDb, SqlValue } from "./registry.js";

// No ALTER/INDEX on populated data. One small cursor per outstanding purge;
// only actual ownership disputes retain a link after the directory goes away.
export const HISTORY_PURGE_READER: Migration = {
  id: "history.1-paged-purge",
  statements: [
    `CREATE TABLE history_purges(conversation_id TEXT PRIMARY KEY, position TEXT NOT NULL)`,
    `CREATE TABLE history_disputes(conversation_id TEXT NOT NULL, thread_id TEXT NOT NULL,
       retained INTEGER, PRIMARY KEY(conversation_id, thread_id)) WITHOUT ROWID`,
  ],
};

const COUNT_ATTEMPTS = 3;
const THREADS = 64;
const ROWS = 4096;
// Check the session alias before removing its raw holder. A holder or route
// already retired by a previous phase no longer qualifies on the next pass.
const directories = ["claude_sessions", "history_routes", "agent_log_holders", "agent_threads", "claude_sessions"] as const;
// Before activation: the log holders as ever, then the sessions, at a phase of
// their own. Up to d0b0d52cd6 a purge ended at phase 3 without them, and reads
// any later phase as finished, so a rollback ends it instead of walking on.
const LEGACY_HOLDERS = 2;
const LEGACY_DONE = 3;
const LEGACY_SESSIONS = 4;
// Keep the retirement list this short before adding a page of sessions: a
// rollback drains eight a second and takes more than ten in a row for a loop.
const RETIRING = 8;
type Check = { id: string; table: number; after?: SqlValue };
type Count = { id: string; rows: number; table: number; after?: SqlValue[]; attempts?: number };
type Position = {
  generation: string; updated?: number; counting?: boolean; unknown?: number;
  legacy: boolean; phase: number; row: number; through?: number; check?: Check;
  counted?: string; count?: Count; threads: number; rows: number;
};
export const historyProgress = (db: OwnerDb, conversation: string) =>
  db.one<{ position: string }>("SELECT position FROM history_purges WHERE conversation_id=?", conversation);

// Validate *all* ownership tags, without walking an entire healthy helper in
// one SQLite statement. Both seeks use the existing (thread_id, key) index.
const checkThread = (db: OwnerDb, conversation: string, check: Check, budget: { left: number }) => {
  const { id } = check;
  const home = sourceHome(db, id);
  if (home.disputed || home.conversation !== conversation || db.one("SELECT 1 FROM history_conflicts WHERE thread_id=?", id))
    return "conflict";
  while (check.table < 2 && budget.left > 0) {
    const [table, key] = check.table === 0 ? ["agent_log_records", "seq"] : ["claude_sessions", "session_id"];
    const where = check.after === undefined ? "" : ` AND ${key}>?`;
    const limit = budget.left;
    const page = db.one<{ n: number; last: string | number; mismatch: number }>(
      `SELECT count(*) n, max(k) last, max(conversation_id<>?) mismatch
         FROM (SELECT ${key} k,conversation_id FROM ${table} WHERE thread_id=?${where} ORDER BY ${key} LIMIT ?)`,
      conversation, id, ...(check.after === undefined ? [] : [check.after]), limit,
    )!;
    budget.left -= page.n;
    if (page.mismatch) return "conflict";
    if (page.n === limit) check.after = page.last;
    else {
      check.table++;
      delete check.after;
    }
  }
  return check.table === 2 ? "owned" : "pending";
};

// Count rows from the authority, never both a verified child and the old
// source. Even one disputed session can have millions of chunk descriptors.
const countHot = (db: OwnerDb, count: Count): boolean => {
  for (; count.table < historyTables.length; count.table++) {
    const table = historyTables[count.table]!;
    const keys = historyKeys[table];
    const fields = keys.join(",");
    // sql-binds: at most four historyKeys columns plus thread id and limit.
    const after = count.after ? ` AND (${fields})>(${keys.map(() => "?").join(",")})` : "";
    const query = `SELECT ${fields} FROM ${table} WHERE thread_id=?${after} ORDER BY ${fields}`;
    const args = [count.id, ...(count.after ?? [])];
    const last = db.one<HistoryRow>(`${query} LIMIT 1 OFFSET ?`, ...args, ROWS - 1);
    if (last) {
      count.after = keys.map(k => last[k]!);
      count.rows += ROWS;
      return false;
    }
    count.rows += db.one<{ n: number }>(`SELECT count(*) n FROM (${query} LIMIT ?)`, ...args, ROWS)!.n;
    delete count.after;
  }
  return true;
};

type Entry = { n: number; thread_id: string; updated_at?: number };
// The three indexed directories need only rows from this conversation. The
// thread index has a descending timestamp before its implicit ascending rowid;
// finish the timestamp's ties, then seek straight into older timestamps.
const directoryPage = (ctx: OwnerContext, conversation: string, p: Position, limit: number) => {
  const table = directories[p.phase]!;
  const { db } = ctx;
  if (table === "claude_sessions") {
    // No conversation index. Stop on *either* 4K inspected keys or 64 hits;
    // do not read the next 4K repeatedly on a densely matching conversation.
    p.through ??= db.one<{ n: number }>("SELECT coalesce(max(rowid),0) n FROM claude_sessions")!.n;
    const rows: Entry[] = [];
    let inspected = 0, last = p.row;
    for (const row of ctx.storage.sql.exec<Entry & { conversation_id: string }>(
      "SELECT rowid n,thread_id,conversation_id FROM claude_sessions WHERE rowid>? AND rowid<=? ORDER BY rowid LIMIT ?",
      p.row, p.through, ROWS,
    )) {
      inspected++;
      last = row.n;
      if (row.conversation_id !== conversation && parseSessionKey(row.thread_id)?.conversation !== conversation) continue;
      rows.push(row);
      if (rows.length === limit) break;
    }
    return { rows, more: inspected === ROWS || rows.length === limit, last };
  }
  let rows: Entry[];
  if (table === "agent_threads") {
    if (p.updated === undefined) {
      rows = db.all<Entry>(
        `SELECT rowid n,thread_id,updated_at FROM agent_threads WHERE conversation_id=?
         ORDER BY updated_at DESC,rowid LIMIT ?`, conversation, limit,
      );
    } else {
      rows = db.all<Entry>(
        `SELECT rowid n,thread_id,updated_at FROM agent_threads WHERE conversation_id=? AND updated_at=? AND rowid>?
         ORDER BY rowid LIMIT ?`, conversation, p.updated, p.row, limit,
      );
      if (rows.length < limit) rows.push(...db.all<Entry>(
        `SELECT rowid n,thread_id,updated_at FROM agent_threads WHERE conversation_id=? AND updated_at<?
         ORDER BY updated_at DESC,rowid LIMIT ?`, conversation, p.updated, limit - rows.length,
      ));
    }
  } else {
    rows = db.all<Entry>(
      `SELECT rowid n,thread_id FROM ${table} WHERE conversation_id=? AND rowid>? ORDER BY rowid LIMIT ?`,
      conversation, p.row, limit,
    );
  }
  return { rows, more: rows.length === limit, last: rows.at(-1)?.n ?? p.row };
};

const scan = (ctx: OwnerContext, conversation: string, p: Position) => {
  const { db } = ctx;
  const budget = { left: ROWS };
  const verify = () => {
    const check = p.check!;
    const answer = checkThread(db, conversation, check, budget);
    if (answer === "pending") return false;
    if (answer === "conflict") quarantineHistory(db, check.id, conversation);
    else if (p.legacy && p.phase === LEGACY_HOLDERS) {
      // Before activation the holder is the legacy deletion boundary for
      // logs. Keep the original per-segment jobs. A session has no holder:
      // its own proven row is the boundary, and the outbox below drains it.
      const segments = new Set<string>();
      const removed = reclaimHistoryPage(ctx, "agent_log_records", check.id, { conversation, segments });
      if (removed < 0) {
        quarantineHistory(db, check.id, conversation);
        delete p.check;
        return true;
      }
      if (segments.size) ctx.jobs.schedule(AGENT_LOG_SEGMENT_DELETE_JOB, 0, { keys: [...segments] });
      if (removed) {
        budget.left = 0;
        if (db.one("SELECT 1 FROM agent_log_records WHERE thread_id=? LIMIT 1", check.id)) return false;
      }
      db.run("DELETE FROM agent_log_holders WHERE thread_id=?", check.id);
    } else deleteThreadHistory(db, ctx.jobs, check.id);
    delete p.check;
    return true;
  };
  let left = p.check ? THREADS - 1 : THREADS;
  if (p.check && (!verify() || !budget.left)) return false;
  while (p.phase < (p.legacy ? LEGACY_SESSIONS + 1 : LEGACY_SESSIONS)) {
    if (p.phase === LEGACY_SESSIONS && db.one("SELECT 1 FROM history_deletions LIMIT 1 OFFSET ?", RETIRING)) return false;
    const table = directories[p.phase]!;
    const page = directoryPage(ctx, conversation, p, left);
    for (const { n, thread_id: id, updated_at } of page.rows) {
      p.row = n;
      if (updated_at !== undefined) p.updated = updated_at;
      left--;
      if (db.one("SELECT 1 FROM history_deletions WHERE thread_id=? AND legacy=1 LIMIT 1", id) &&
          !db.one("SELECT 1 FROM history_routes WHERE thread_id=?", id)) continue;
      if (table === "agent_threads" && !["agent_log_holders", "history_routes", ...historyTables].some(
        t => db.one(`SELECT 1 FROM ${t} WHERE thread_id=? LIMIT 1`, id),
      )) continue;
      p.check = { id, table: 0 };
      if (!verify() || !budget.left) return false;
    }
    if (page.more) {
      p.row = page.last;
      return false;
    }
    delete p.updated;
    p.phase = p.legacy ? LEGACY_SESSIONS + (p.phase - LEGACY_HOLDERS) : p.phase + 1;
    p.row = 0;
    delete p.through;
  }
  return true;
};

// The caller keeps the conversation tombstoned and reschedules the same
// durable job until this returns true. Do not remove its directory sooner.
export const purgeHistoryPage = async (ctx: OwnerContext, conversation: string, current: () => boolean) => {
  const { db } = ctx;
  const saved = historyProgress(db, conversation);
  const legacy = !db.one("SELECT 1 FROM history_enabled");
  const p: Position = saved ? JSON.parse(saved.position) : {
    generation: readOwnerState(db).generation, legacy, phase: legacy ? LEGACY_HOLDERS : 0, row: 0, threads: 0, rows: 0,
  };
  // Begun by d0b0d52cd6 or earlier, and at its end there. Counted disputes
  // keep their number; only ones found from here on are still to be counted.
  if (p.legacy && p.phase === LEGACY_DONE) {
    Object.assign(p, { phase: LEGACY_SESSIONS, row: 0 });
    for (const key of ["counting", "counted", "count"] as const) delete p[key];
  }
  const persist = () => {
    db.run("INSERT OR REPLACE INTO history_purges VALUES(?,?)", conversation, JSON.stringify(p));
    return false;
  };
  if (!p.counting && !ctx.storage.transactionSync(() => scan(ctx, conversation, p) || persist())) return false;
  p.counting = true;
  // One bounded count per alarm, exactly once per distinct disputed key.
  const next = db.one<{ thread_id: string }>(
    "SELECT thread_id FROM history_disputes WHERE conversation_id=? AND thread_id>? AND retained IS NULL ORDER BY thread_id LIMIT 1",
    conversation, p.counted ?? "",
  );
  if (next) {
    const id = next.thread_id;
    const count: Count = p.count ??= { id, rows: 0, table: 0 };
    const route = db.one<{ incarnation: string }>("SELECT incarnation FROM history_routes WHERE thread_id=?", id);
    let unknown = false;
    if (route) {
      // Persist the attempt before yielding. A repeatedly unavailable child
      // (even an eviction during RPC) must not block a deletion for a count.
      unknown = (count.attempts ?? 0) >= COUNT_ATTEMPTS;
      if (!unknown) {
        count.attempts = (count.attempts ?? 0) + 1;
        persist();
        try {
          const result = await Promise.race([
            releasingStub(ctx.env.THREAD_HISTORIES.getByName(route.incarnation)).retainedRows(),
            scheduler.wait(2_000).then(() => undefined),
          ]);
          unknown = result === undefined;
          if (result !== undefined) count.rows = result;
        } catch {
          unknown = true;
        }
        if (!current()) return false;
        if (unknown && count.attempts < COUNT_ATTEMPTS) return false;
      }
    } else if (!countHot(db, count)) return persist();
    if (db.one("SELECT 1 FROM agent_log_holders WHERE thread_id=?", id)) count.rows++;
    // NULL is uncounted; -1 is terminal and included in the unknown tally.
    db.run("UPDATE history_disputes SET retained=? WHERE conversation_id=? AND thread_id=?", unknown ? -1 : count.rows, conversation, id);
    if (unknown) p.unknown = (p.unknown ?? 0) + 1;
    p.counted = id;
    p.threads++;
    p.rows += count.rows;
    delete p.count;
    return persist();
  }
  db.run("DELETE FROM history_purges WHERE conversation_id=?", conversation);
  if (p.threads) console.warn(JSON.stringify({ event: "conversation_purge_history_retained", threads: p.threads, rows: p.rows, unknown: p.unknown ?? 0 }));
  return true;
};
