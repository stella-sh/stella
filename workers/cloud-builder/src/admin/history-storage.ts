import { parseSessionKey, sessionKeyForm, sessionOwnership } from "../claude-session-key.js";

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
const FORMS = 64;
// The legacy unanchored count joins the full key. Separately look up the
// helper suffix, in a bounded set of indexed joins, and use exactly the
// mover's parser and decision. One outcome per session, never return IDs:
// an unreadable key is reported only by its masked form.
const sessionCounts = (sql: SqlStorage, after: number, through: number, deletions: boolean) => {
  const counts = { mainChat: 0, scheduledRun: 0, helperMatched: 0, helperMissing: 0, mismatch: 0, unreadable: 0 };
  const unreadableForms: Record<string, number> = {};
  let deletedConversation = 0;
  for (const row of sql.exec<{
    key: string; tag: string; thread: string | null; holder: string | null; deleted: number;
  }>(
    `WITH page AS MATERIALIZED (
       SELECT thread_id AS key, conversation_id AS tag,
              CASE WHEN instr(thread_id, ':') > 0 THEN substr(thread_id, instr(thread_id, ':') + 1) END AS helper
       FROM claude_sessions WHERE rowid > ? AND rowid <= ? ORDER BY rowid LIMIT ?
     ) SELECT p.key, p.tag, a.conversation_id AS thread, h.conversation_id AS holder,
         ${deletions ? "EXISTS (SELECT 1 FROM conversations c WHERE c.conversation_id = p.tag AND c.deleted_at IS NOT NULL)" : "0"} AS deleted
       FROM page p LEFT JOIN agent_threads a ON a.thread_id = p.helper
       LEFT JOIN agent_log_holders h ON h.thread_id = p.helper`,
    after, through, PAGE,
  )) {
    const outcome = sessionOwnership(parseSessionKey(row.key), row.tag, row.thread, row.holder);
    counts[outcome]++;
    deletedConversation += row.deleted;
    if (outcome !== "unreadable") continue;
    const form = sessionKeyForm(row.key, row.tag);
    const slot = form in unreadableForms || Object.keys(unreadableForms).length < FORMS ? form : "<more forms>";
    unreadableForms[slot] = (unreadableForms[slot] ?? 0) + 1;
  }
  return { sessionKeys: counts, unreadableForms, deletedConversation };
};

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
  const quarantinedDeleted = exists("history_disputes") && exists("conversations")
    ? sql.exec<{ n: number }>(
      `SELECT count(DISTINCT d.thread_id) n FROM history_disputes d JOIN conversations c
         ON c.conversation_id=d.conversation_id WHERE c.deleted_at IS NOT NULL`,
    ).one().n : 0;
  const sessions = table === "claude_sessions" ? sessionCounts(sql, after, end, exists("conversations")) : undefined;
  return { table, available: true, ...stats, ...sessions, through: end, next: stats.scanned === PAGE && stats.cursor < end ? stats.cursor : null, quarantined, quarantinedDeleted };
};
