import { DatabaseSync } from "node:sqlite";
import { applyConnectionPragmas } from "@stella/node-shared/storage/schema";
import { SqliteConnection } from "@stella/node-shared/storage/shared";
import { checkpointConnectionOffThread } from "@stella/node-shared/storage/wal-checkpoints";
import { hostRunsInEngine } from "@stella/node-shared/shared/engine-native";
import type { CloudConversationCacheLifecycleAuthority } from "@stella/contracts/cloud-conversation-cache";
import { CloudConversationCacheStore } from "./cloud-conversation-cache-store.js";

export type CloudCacheRequest = { id: number; operation: string; payload: unknown };
export type CloudCacheReply =
  | { id: number; result: unknown; authority: CloudConversationCacheLifecycleAuthority | null }
  | { id: number; error: string };

/** Opens the cache database and answers requests one at a time; a "close" reply means the database is closed. */
export function openCloudConversationCache(databasePath: string): (request: CloudCacheRequest) => CloudCacheReply {
  const db = new SqliteConnection(new DatabaseSync(databasePath));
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