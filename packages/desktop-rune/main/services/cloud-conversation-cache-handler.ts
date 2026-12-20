import { isSqliteFull } from "@stella/node-shared/storage/desktop-transaction.js";
import { finishEraseRewrite, isSqliteBusyError } from "@stella/node-shared/storage/erase-rewrite.js";
import { DatabaseSync } from "node:sqlite";
import { applyConnectionPragmas } from "@stella/node-shared/storage/schema";
import { SqliteConnection } from "@stella/node-shared/storage/shared";
import { checkpointConnectionOffThread } from "@stella/node-shared/storage/wal-checkpoints";
import { hostRunsInEngine } from "@stella/node-shared/shared/engine-native";
import type { CloudConversationCacheLifecycleAuthority } from "@stella/contracts/cloud-conversation-cache";
import { CloudConversationCacheStore } from "./cloud-conversation-cache-store.js";

const AGENT_THREAD_TABLES = [
  "computer_agent_cloud_outbox",
  "computer_agent_cloud_thread_owners",
  "computer_agent_cloud_retired_generations",
  "claude_session_sync_files",
  "claude_session_sync_sessions",
] as const;

/** The runtime's own rows about those agent threads in the same database (cloud outbox, owners, Claude session sync). */
const eraseAgentThreadRows = (db: SqliteConnection, threadPrefix: string): void => {
  for (const table of AGENT_THREAD_TABLES) {
    const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
    if (!exists) continue;
    db.statements.prepare(`DELETE FROM ${table} WHERE substr(thread_id, 1, length(?)) = ?`).run(threadPrefix, threadPrefix);
  }
};

// Old versions left text on freed pages even in a cache with no local chats.
// The delete already committed the idle rewrite request. Leave it pending on
// FULL or contention, including a checkpoint reporting BUSY as a result row.
const rewriteErasedCache = (db: SqliteConnection): void => {
  let rewritten = false;
  try {
    db.exec("VACUUM");
    rewritten = true;
  } catch (error) {
    if (!isSqliteFull(error) && !isSqliteBusyError(error)) throw error;
  }
  // Even a failed VACUUM may have grown the WAL into the last free space.
  try {
    const checkpoint = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number };
    if (rewritten && !checkpoint.busy) finishEraseRewrite(db);
  } catch (error) {
    if (!isSqliteFull(error) && !isSqliteBusyError(error)) throw error;
  }
};

export type CloudCacheRequest = { id: number; operation: string; payload: unknown };
export type CloudCacheReply =
  | { id: number; result: unknown; authority: CloudConversationCacheLifecycleAuthority | null }
  | { id: number; error: string };

/** Opens the cache database and answers requests one at a time; a "close" reply means the database is closed. */
export function openCloudConversationCache(databasePath: string): (request: CloudCacheRequest) => CloudCacheReply {
  const db = new SqliteConnection(new DatabaseSync(databasePath));
  // With secure_delete on, so erased messages don't stay readable in the pages their rows leave.
  applyConnectionPragmas(db);
  if (hostRunsInEngine()) checkpointConnectionOffThread(db, databasePath);
  const store = new CloudConversationCacheStore(db);
  return ({ id, operation, payload }) => {
    try {
      let result: unknown;
      switch (operation) {
        case "retain":
          result = store.retainAccountScope(payload);
          break;
        case "activate":
          result = store.activateAuthority(payload);
          break;
        case "read":
          result = store.read(payload);
          break;
        case "read-serialized":
          result = store.readSerialized(payload);
          break;
        case "peek":
          result = store.readSerialized(payload, false);
          break;
        case "replace":
          result = store.replace(payload);
          break;
        case "purge":
          result = store.purgeConversation(payload);
          break;
        case "erase-agent-threads":
          result = store.eraseAgentThreadRecords(payload);
          eraseAgentThreadRows(db, (payload as { threadPrefix: string }).threadPrefix);
          rewriteErasedCache(db);
          break;
        case "close":
          db.close();
          return { id, result: null, authority: null };
        default:
          throw new Error("Unknown cloud cache operation.");
      }
      return { id, result, authority: store.getActiveAuthority() };
    } catch (error) {
      return { id, error: error instanceof Error ? error.message : "Cloud cache operation failed." };
    }
  };
}