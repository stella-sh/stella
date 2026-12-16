// Read-only even on a cold Gate: never open the OwnerStore or apply a migration.
// Count records, not distinct threads. Never return IDs, content or ticket keys.
const sources = ["agent_log_holders", "claude_sessions", "agent_log_records", "history_routes", "history_uploads"] as const;
type Source = typeof sources[number];
export type HistoryPage = { table: Source; after: number; through: number | null };
export const historyPage = (params: URLSearchParams): HistoryPage | null => {
  const table = params.get("history") as Source;
  const after = Number(params.get("after") ?? 0);
  const through = params.has("through") ? Number(params.get("through")) : null;
  if (!sources.includes(table) || !Number.isSafeInteger(after) || after < 0) return null;
  if (through !== null && (!Number.isSafeInteger(through) || through < after)) return null;
  return { table, after, through };
};

const PAGE = 2048;
export const historyStorage = (sql: SqlStorage, { table, after, through }: HistoryPage) => {
  if (!sources.includes(table)) throw new Error("Unknown history source");
  const exists = (name: string) => sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name).toArray().length > 0;
  if (!exists(table) || !exists("agent_threads") || !exists("agent_log_holders") || !exists("claude_sessions")) {
    return { table, available: false, next: null, through: 0 };
  }
  const end = through ?? sql.exec<{ n: number }>(`SELECT coalesce(max(rowid),0) n FROM ${table}`).one().n;
  const routed = exists("history_routes");
  // The first session can be stale. Use it only to detect disagreement
  // between multiple unanchored sessions; it must not overrule a real home.
  const anchor = routed ? "coalesce(a.conversation_id,h.conversation_id,r.conversation_id)" : "coalesce(a.conversation_id,h.conversation_id)";
  const same = `coalesce(${anchor},c.conversation_id) <> p.conversation_id`;
  const stats = sql.exec<{ scanned: number; cursor: number; conflicts: number; unanchored: number; otherHolder: number }>(
    `WITH p AS MATERIALIZED (
      SELECT rowid AS cursor,thread_id,conversation_id${table === "claude_sessions" ? ",device_id" : ""}
      FROM ${table} WHERE rowid>? AND rowid<=? ORDER BY rowid LIMIT ?
    ) SELECT count(*) scanned,coalesce(max(cursor),0) cursor,
       count(*) FILTER (WHERE ${same}) conflicts,
       count(*) FILTER (WHERE a.thread_id IS NULL AND h.thread_id IS NULL ${routed ? "AND r.thread_id IS NULL" : ""}) unanchored,
       ${table === "claude_sessions" ? "count(*) FILTER (WHERE h.holder IS NOT NULL AND h.holder<>('device:'||p.device_id))" : "0"} otherHolder
       FROM p LEFT JOIN agent_threads a ON a.thread_id=p.thread_id
       LEFT JOIN agent_log_holders h ON h.thread_id=p.thread_id
       ${routed ? "LEFT JOIN history_routes r ON r.thread_id=p.thread_id" : ""}
       LEFT JOIN claude_sessions c ON c.rowid=CASE WHEN ${anchor} IS NULL
         THEN (SELECT rowid FROM claude_sessions WHERE thread_id=p.thread_id LIMIT 1) END`,
    after, end, PAGE,
  ).one();
  const quarantined = exists("history_conflicts") ? sql.exec<{ n: number }>("SELECT count(*) n FROM history_conflicts").one().n : 0;
  return { table, available: true, ...stats, through: end, next: stats.scanned === PAGE && stats.cursor < end ? stats.cursor : null, quarantined };
};