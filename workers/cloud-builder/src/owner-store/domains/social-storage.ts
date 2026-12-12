import type { HubStorage } from "../../social/protocol.js";
import { RpcError } from "../errors.js";
import type { OwnerContext } from "../registry.js";
import { driveStorage } from "./drive.js";
import { hubStub, hubValue, readMe } from "./social-core.js";

const BACKFILL = "social.storageBackfill";
const RECONCILE = "social.storageReconcile";

/** A hub owns its files. The gate mirrors one monotonic snapshot per hub, even after leaving. */
export const SOCIAL_STORAGE_MIGRATION = {
  id: "social.12-storage",
  statements: [
    `CREATE TABLE social_storage (hub_id TEXT PRIMARY KEY, version INTEGER NOT NULL, bytes INTEGER NOT NULL)`,
    `CREATE TABLE social_storage_holds (id TEXT PRIMARY KEY, hub_id TEXT NOT NULL, bytes INTEGER NOT NULL)`,
    `INSERT INTO social_storage SELECT DISTINCT hub_id, -1, 0 FROM social_inbox`,
    `INSERT OR IGNORE INTO social_storage SELECT DISTINCT hub_id, -1, 0 FROM social_files WHERE hub_id IS NOT NULL`,
    `INSERT INTO owner_jobs (id, kind, run_at, payload, attempts)
       SELECT 'social.storageBackfill', 'social.storageBackfill', 0, '{}', 0 WHERE EXISTS (SELECT 1 FROM social_storage)`,
    `DELETE FROM social_sent_bytes`,
  ],
};

export const adoptStorage = (ctx: OwnerContext, snapshot: HubStorage): null => {
  if (readMe(ctx.db)?.person_id === snapshot.personId) {
    ctx.db.run(
      `INSERT INTO social_storage (hub_id, version, bytes) VALUES (?, ?, ?)
       ON CONFLICT(hub_id) DO UPDATE SET version = excluded.version, bytes = excluded.bytes
         WHERE excluded.version > social_storage.version`,
      snapshot.hubId, snapshot.version, snapshot.bytes,
    );
  }
  return null;
};

const refresh = async (ctx: OwnerContext, hubId: string): Promise<void> => {
  const me = readMe(ctx.db);
  if (!me) return;
  const answer = await hubStub(ctx.env, hubId).storageFor({ personId: me.person_id });
  if (!answer.ok && answer.code === "NOT_FOUND") {
    ctx.db.run("DELETE FROM social_storage WHERE hub_id = ? AND version = -1", hubId);
    return;
  }
  adoptStorage(ctx, await hubValue(answer));
};

const backfill = async (ctx: OwnerContext): Promise<void> => {
  const batch = ctx.db.all<{ hub_id: string }>("SELECT hub_id FROM social_storage WHERE version = -1 LIMIT 36");
  if (!batch.length || !readMe(ctx.db)) return;
  await Promise.all(batch.map(({ hub_id }) => refresh(ctx, hub_id)));
  if (batch.length === 36) ctx.jobs.schedule(BACKFILL, ctx.now, {}, { id: BACKFILL });
};

export const socialStorageJobs = {
  [BACKFILL]: { run: backfill, maxAttempts: 50 },
  [RECONCILE]: {
    run: async (ctx: OwnerContext, raw: unknown) => {
      const { id } = raw as { id: string };
      const hold = ctx.db.one<{ hub_id: string }>("SELECT hub_id FROM social_storage_holds WHERE id = ?", id);
      if (!hold) return;
      await refresh(ctx, hold.hub_id);
      ctx.db.run("DELETE FROM social_storage_holds WHERE id = ?", id);
    },
    maxAttempts: 50,
  },
};

/** Before issuing an upload URL and again, atomically with a hold, before committing the whole message. */
export const checkStorage = (ctx: OwnerContext, bytes: number): void => {
  if (ctx.db.one("SELECT 1 AS x FROM social_storage WHERE version = -1 LIMIT 1")) {
    throw new RpcError("UNAVAILABLE", "Stella is checking your Drive storage. Try again in a moment.");
  }
  const { totalBytes, quota } = driveStorage(ctx, true);
  if (totalBytes + bytes > quota.totalBytes) {
    throw new RpcError("FORBIDDEN", "Not enough space. Delete files in Drive or attachments you sent, or choose a larger plan.", { reason: "social_drive_full" });
  }
};

/** A hold survives a missing hub reply. Only a definitive rejection, or the hub's own total, can clear it. */
export const holdStorage = (ctx: OwnerContext, hubId: string, bytes: number): string => {
  checkStorage(ctx, bytes);
  const id = `${RECONCILE}:${crypto.randomUUID()}`;
  ctx.db.run("INSERT INTO social_storage_holds (id, hub_id, bytes) VALUES (?, ?, ?)", id, hubId, bytes);
  ctx.jobs.schedule(RECONCILE, ctx.now + 60_000, { id }, { id });
  return id;
};

export const settleStorage = (ctx: OwnerContext, id: string, snapshot?: HubStorage): void => {
  if (snapshot) adoptStorage(ctx, snapshot);
  ctx.db.run("DELETE FROM social_storage_holds WHERE id = ?", id);
  ctx.jobs.cancel(id);
};