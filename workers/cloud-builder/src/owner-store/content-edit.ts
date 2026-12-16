import { RpcError } from "./errors.js";
import type { OwnerDbReader } from "./registry.js";

// Only suspended requests need a lifetime token. An isolate eviction cancels
// every such request, so no tombstone/version column has to live forever.
type Token = { id: string; scope: string; stale: boolean };
export const staleContent = () => new RpcError("CONFLICT", "This item was deleted. Open it again before saving.", { retryable: false });
const KEY = "content.inFlight";
const pending = (db: OwnerDbReader) => db.memory?.get(KEY) as Set<Token> | undefined;

export const beginEdit = (db: OwnerDbReader, name: string, input: unknown) => {
  if (!input || typeof input !== "object") return;
  const { viewId, conversationId, slug, scheduleId } = input as Record<string, unknown>;
  let id: string;
  let scope = "";
  if (name === "viewStorage.write" && typeof viewId === "string") {
    id = "storage:" + viewId;
    scope = viewId.split("/")[0]!;
  } else if ((name === "viewIndex.record" || name === "viewIndex.setData" || name === "conversations.publishView") &&
    typeof conversationId === "string" && typeof slug === "string") {
    id = `view:${conversationId}/${slug}`;
    scope = conversationId;
  } else if (name.startsWith("schedules.") && name !== "schedules.remove" && !(name === "schedules.tool" && (input as { action?: unknown }).action === "remove") && typeof scheduleId === "string") {
    id = "schedule:" + scheduleId;
  } else return;
  const edits = pending(db) ?? new Set<Token>();
  const token = { id, scope, stale: false };
  edits.add(token);
  db.memory?.set(KEY, edits);
  return {
    check: () => {
      if (token.stale) throw staleContent();
    },
    release: () => { edits.delete(token); },
  };
};

export const endItem = (db: OwnerDbReader, kind: "storage" | "view" | "schedule", item: string) => {
  const id = `${kind}:${item}`;
  for (const entry of pending(db) ?? []) if (entry.id === id) entry.stale = true;
};

export const endScope = (db: OwnerDbReader, scope: string) => {
  for (const entry of pending(db) ?? []) if (entry.scope === scope) entry.stale = true;
};