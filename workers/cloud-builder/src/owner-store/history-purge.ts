import { parseSessionKey } from "../claude-session-key.js";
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

const THREADS = 64;
const ROWS = 4096;
// Check the session alias before removing its raw holder. A holder or route
// already retired by a previous phase no longer qualifies on the next pass.
const directories = ["claude_sessions", "history_routes", "agent_log_holders", "agent_threads"] as const;
type Check = { id: string; table: number; after?: SqlValue };
type Count = { id: string; rows: number; table: number; after?: SqlValue[] };
type Position = {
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

const scan = (ctx: OwnerContext, conversation: string, p: Position) => {
  const { db } = ctx;
  const budget = { left: ROWS };
  const verify = () => {
    const check = p.check!;
    const answer = checkThread(db, conversation, check, budget);
    if (answer === "pending") return false;
    if (answer === "conflict") quarantineHistory(db, check.id, conversation);
    else if (p.legacy) {
      // Before activation the holder is the legacy deletion boundary. Keep
      // the original per-segment jobs; do not sweep v1 session prefixes or
      // start retiring uploads while a pre-ticket client can still be live.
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
  if (p.check && (!verify() || !budget.left)) return false;
  let left = THREADS;
  while (p.phase < (p.legacy ? directories.indexOf("agent_log_holders") + 1 : directories.length)) {
    const table = directories[p.phase]!;
    // A rowid high-water also prevents new unrelated work from extending
    // this pass forever. Never filter a non-indexed conversation before LIMIT.
    p.through ??= db.one<{ n: number }>(`SELECT coalesce(max(rowid),0) n FROM ${table}`)!.n;
    const page = db.all<{ n: number; thread_id: string; conversation_id: string }>(
      `SELECT rowid n,thread_id,conversation_id FROM ${table} WHERE rowid>? AND rowid<=? ORDER BY rowid LIMIT ?`,
      p.row, p.through, left,
    );
    for (const { n, thread_id: id, conversation_id: tag } of page) {
      p.row = n;
      left--;
      if (tag !== conversation && !(table === "claude_sessions" && parseSessionKey(id)?.conversation === conversation)) continue;
      if (db.one("SELECT 1 FROM history_deletions WHERE thread_id=? AND legacy=1 LIMIT 1", id) &&
          !db.one("SELECT 1 FROM history_routes WHERE thread_id=?", id)) continue;
      if (table === "agent_threads" && !["agent_log_holders", "history_routes", ...historyTables].some(
        t => db.one(`SELECT 1 FROM ${t} WHERE thread_id=? LIMIT 1`, id),
      )) continue;
      p.check = { id, table: 0 };
      if (!verify() || !budget.left) return false;
    }
    if (!left) return false;
    p.phase++;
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
    legacy, phase: legacy ? directories.indexOf("agent_log_holders") : 0, row: 0, threads: 0, rows: 0,
  };
  const persist = () => {
    db.run("INSERT OR REPLACE INTO history_purges VALUES(?,?)", conversation, JSON.stringify(p));
    return false;
  };
  if (!ctx.storage.transactionSync(() => scan(ctx, conversation, p) || persist())) return false;
  // One bounded count per alarm, exactly once per distinct disputed key.
  const next = db.one<{ thread_id: string }>(
    "SELECT thread_id FROM history_disputes WHERE conversation_id=? AND thread_id>? AND retained IS NULL ORDER BY thread_id LIMIT 1",
    conversation, p.counted ?? "",
  );
  if (next) {
    const id = next.thread_id;
    const count = p.count ??= { id, rows: 0, table: 0 };
    const route = db.one<{ incarnation: string }>("SELECT incarnation FROM history_routes WHERE thread_id=?", id);
    if (route) {
      persist();
      const rows = await releasingStub(ctx.env.THREAD_HISTORIES.getByName(route.incarnation)).retainedRows();
      if (!current()) return false;
      count.rows = rows;
    } else if (!countHot(db, count)) return persist();
    if (db.one("SELECT 1 FROM agent_log_holders WHERE thread_id=?", id)) count.rows++;
    db.run("UPDATE history_disputes SET retained=? WHERE conversation_id=? AND thread_id=?", count.rows, conversation, id);
    p.counted = id;
    p.threads++;
    p.rows += count.rows;
    delete p.count;
    return persist();
  }
  db.run("DELETE FROM history_purges WHERE conversation_id=?", conversation);
  if (p.threads) console.warn(JSON.stringify({ event: "conversation_purge_history_retained", threads: p.threads, rows: p.rows }));
  return true;
};
