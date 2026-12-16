import { beginEdit } from "./content-edit.js";
import { useStorage } from "./content-retirement.js";
import { accountResettingError, readOwnerState } from "./owner-state.js";
import { RpcError } from "./errors.js";
import type { OwnerContext } from "./registry.js";

// These commands save user content. Don't block reset/status, purge workers,
// reminder delivery or settlement callbacks needed to finish a purge.
export const savesContent = (name: string) =>
  name === "viewStorage.write" || (name.startsWith("viewIndex.") && name !== "viewIndex.get" && name !== "viewIndex.data") ||
  name === "conversations.publishView" || name === "conversations.bootstrap" ||
  (name.startsWith("schedules.") && !["schedules.get", "schedules.computerBack", "schedules.runSettled"].includes(name));

export const fenceSavedWrite = (ctx: OwnerContext, name: string, args: unknown, expected?: string): OwnerContext => {
  if (!savesContent(name)) return ctx;
  const { db } = ctx;
  const input = args as { viewId?: string; conversationId?: string } | undefined;
  const scope = name === "viewStorage.write" && typeof input?.viewId === "string" ? input.viewId.split("/")[0]
    : name === "viewIndex.record" || name === "viewIndex.setData" || name === "conversations.publishView" ? input?.conversationId : undefined;
  const generation = expected ?? readOwnerState(db).generation;
  const checkAccount = () => {
    const state = readOwnerState(db);
    if (state.closed) throw new RpcError("FORBIDDEN", "This account was deleted.");
    if (generation !== state.generation) {
      throw new RpcError("CONFLICT", "The account was reset. Open it again before saving.", { retryable: false });
    }
    if (state.purge) throw accountResettingError();
  };
  checkAccount();
  if (typeof scope === "string" && db.one("SELECT 1 FROM conversations WHERE conversation_id=? AND deleted_at IS NOT NULL", scope)) {
    throw new RpcError("NOT_FOUND", "That conversation was deleted.", { retryable: false });
  }
  // On the first offline open after expiry, complete the old retirement
  // before the edit acquires the new lifetime. This path has not yielded.
  if (name === "viewStorage.write" && typeof input?.viewId === "string") useStorage(ctx, input.viewId);
  const edit = beginEdit(db, name, args);
  const check = () => {
    checkAccount();
    edit?.check();
  };
  // Recheck inside the synchronous save, not just at admission. Device,
  // webhook and script validation can all yield to a complete reset. The
  // captured database still uses the same per-owner state cache.
  return {
    ...ctx,
    checkEdit: check,
    releaseEdit: edit?.release,
    db: {
      ...db,
      run: (query, ...params) => {
        check();
        db.run(query, ...params);
      },
    },
  };
};
