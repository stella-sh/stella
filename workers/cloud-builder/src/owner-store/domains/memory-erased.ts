import type { OwnerDbReader } from "../registry.js";

/** When the account's last Memory erase finished, unless Memory from before it was allowed back up from a computer. */
export const memoryErasedAt = (db: OwnerDbReader): number | undefined => {
  const row = db.one<{ completed_at: number | null; stage: string; import_disposition: string }>(
    `SELECT w.completed_at, w.stage, h.import_disposition FROM memory_wipe w, home_state h WHERE w.id = 1 AND h.id = 1`,
  );
  return row && row.stage === "completed" && row.completed_at !== null && row.import_disposition !== "explicit_allowed"
    ? row.completed_at
    : undefined;
};
