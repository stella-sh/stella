import { accountResettingError, readOwnerState } from "./owner-state.js";
import { RpcError } from "./errors.js";
import type { OwnerContext } from "./registry.js";

// These commands save user content. Don't block reset/status, purge workers,
// reminder delivery or settlement callbacks needed to finish a purge.
export const savesContent = (name: string) =>
  name === "viewStorage.write" || (name.startsWith("viewIndex.") && name !== "viewIndex.get" && name !== "viewIndex.data") ||
  name === "conversations.publishView" || name === "conversations.bootstrap" ||
  (name.startsWith("schedules.") && !["schedules.get", "schedules.computerBack", "schedules.runSettled"].includes(name));

export const fenceSavedWrite = (ctx: OwnerContext, name: string, expected?: string): OwnerContext => {
  if (!savesContent(name)) return ctx;
  const { db } = ctx;
  const generation = expected ?? readOwnerState(db).generation;
  const check = () => {
    const state = readOwnerState(db);
    if (state.closed) throw new RpcError("FORBIDDEN", "This account was deleted.");
    if (generation !== state.generation) {
      throw new RpcError("CONFLICT", "The account was reset. Open it again before saving.", { retryable: false });
    }
    if (state.purge || !state.writable) throw accountResettingError();
  };
  check();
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
