import type { OwnerDb, SqlValue } from "./registry.js";
import { sha256Hex } from "../hash.js";

// Only primary-key ranges are walked on the gate. In particular, never add an
// index to the two populated tables: an owner may already be within MB of quota.
export const historyKeys = {
  agent_log_records: ["seq"],
  claude_session_chunks: ["session_id", "path", "generation", "chunk_index"],
  claude_session_files: ["session_id", "path"],
  claude_sessions: ["session_id"],
  claude_session_supersessions: ["session_id"],
} as const;
export type HistoryTable = keyof typeof historyKeys;
export const historyTables = Object.keys(historyKeys) as HistoryTable[];
export type HistoryRow = Record<string, SqlValue>;
export type HistoryEntry = { table: HistoryTable; key: SqlValue[]; row: HistoryRow | null };
/** `made`: the account knows this store holds something. A release behind neither sends nor reads it. */
export type HistoryIdentity = { ownerId: string; threadId: string; incarnation: string; made?: boolean };
export type HistoryAuthority = HistoryIdentity & {
  conversationId: string;
  holder: string | null;
  epoch: number;
  cwd: string | null;
};
// sql-binds: one thread id and at most four static historyKeys columns.
export const matchKey = (table: HistoryTable): string =>
  `thread_id = ? AND ${historyKeys[table].map((k) => `${k} = ?`).join(" AND ")}`;
export const historyRoot = async (ownerId: string): Promise<string> =>
  `conversations/${await sha256Hex(ownerId)}/history/v2/`;
export const historyPrefix = async (id: HistoryIdentity): Promise<string> =>
  `${await historyRoot(id.ownerId)}${id.incarnation}/`;

// Order columns explicitly: SQLite can return a different declaration order on
// a new shard than on an owner that lived through several ALTERs.
export const fingerprint = (page: HistoryEntry[]): Promise<string> =>
  sha256Hex(
    JSON.stringify(
      page.map(({ table, key, row }) => [
        table,
        key,
        row &&
          Object.keys(row)
            .sort()
            .map((k) => [k, row[k]]),
      ]),
    ),
  );
export type ThreadSummary = { entries: number; syncedAt: number | null; tool: string | null; since: number | null };
export const threadSummary = (db: OwnerDb, threadId: string): ThreadSummary => {
  const last = db.one<{ seq: number; created_at: number }>(
    "SELECT seq, created_at FROM agent_log_records WHERE thread_id = ? ORDER BY seq DESC LIMIT 1",
    threadId,
  );
  const result: ThreadSummary = {
    entries: (last?.seq ?? -1) + 1,
    syncedAt: last?.created_at ?? null,
    tool: null,
    since: null,
  };
  const row = db.one<{ role: string; payload_json: string; created_at: number }>(
    `SELECT role, payload_json, created_at FROM agent_log_records WHERE thread_id = ? AND role <> 'checkpoint' ORDER BY seq DESC LIMIT 1`,
    threadId,
  );
  if (row?.role === "assistant" && row.payload_json) {
    try {
      const message = JSON.parse(row.payload_json);
      const call =
        Array.isArray(message?.content) &&
        message.content.find((c: { type?: unknown; name?: unknown }) => c?.type === "toolCall" && typeof c.name === "string");
      if (call) {
        result.tool = call.name.slice(0, 256);
        result.since = typeof message.timestamp === "number" ? message.timestamp : row.created_at;
      }
    } catch {
      /* An opaque record has no directory preview. */
    }
  }
  return result;
};
