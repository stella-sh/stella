import { accountResettingError, readOwnerState } from "./owner-state.js";
import { RpcError } from "./errors.js";
import type { OwnerContext } from "./registry.js";

// These commands save user content. Don't block reset/status, purge workers,
// reminder delivery or settlement callbacks needed to finish a purge.
export const savesContent = (name: string) =>
  name === "viewStorage.write" || name === "viewStorage.saved" || name === "together.write" || name === "together.start" || (name.startsWith("viewIndex.") && name !== "viewIndex.get" && name !== "viewIndex.data") ||
  name === "conversations.publishView" || name === "conversations.bootstrap" ||
  (name.startsWith("schedules.") && !["schedules.get", "schedules.computerBack", "schedules.runSettled"].includes(name));

export const fenceSavedWrite = (ctx: OwnerContext, name: string, args: unknown, expected?: string): OwnerContext => {
  if (!savesContent(name)) return ctx;
  const { db } = ctx;
  const input = args as { viewId?: string; conversationId?: string } | undefined;
  const scope = name === "viewStorage.write" && typeof input?.viewId === "string" ? input.viewId.split("/")[0]
    : name === "viewIndex.record" || name === "viewIndex.setData" || name === "viewStorage.saved" || name === "conversations.publishView" ? input?.conversationId : undefined;
  const generation = expected ?? readOwnerState(db).generation;
  const check = () => {
    const state = readOwnerState(db);
    if (state.closed) throw new RpcError("FORBIDDEN", "This account was deleted.");
    if (generation !== state.generation) {
      throw new RpcError("CONFLICT", "The account was reset. Open it again before saving.", { retryable: false });
    }
    if (state.purge) throw accountResettingError();
  };
  check();
  if (typeof scope === "string" && db.one("SELECT 1 FROM conversations WHERE conversation_id=? AND deleted_at IS NOT NULL", scope)) {
    throw new RpcError("NOT_FOUND", "That conversation was deleted.", { retryable: false });
  }
  // Recheck inside the synchronous save, not just at admission. Device,
  // webhook and script validation can all yield to a complete reset. The
  // captured database still uses the same per-owner state cache.
  return {
    ...ctx,
    db: {
      ...db,
      run: (query, ...params) => {
        check();
        db.run(query, ...params);
      },
    },
  };
};
