import { CONTENT_ACTIVE, CONTENT_JOB } from "./content-format.js";
import type { OwnerContext, OwnerDomain } from "./registry.js";

const RETIRE = "content.retire";
const GRACE = 30 * 86_400_000;

const arm = (ctx: OwnerContext) => {
  const next = ctx.db.one<{ expires: number }>("SELECT expires FROM content_retired ORDER BY expires LIMIT 1");
  if (next) ctx.jobs.schedule(RETIRE, next.expires, null, { id: RETIRE });
  else ctx.jobs.cancel(RETIRE);
};

export const retireStorage = (ctx: OwnerContext, ids: string[]) => {
  if (!CONTENT_ACTIVE && !ctx.db.one("SELECT 1 FROM sqlite_master WHERE name='view_names'")) return;
  const expires = Date.now() + GRACE;
  let changed = false;
  for (const id of ids) {
    if (id.startsWith("stella:account/")) continue;
    if (!ctx.db.one("SELECT 1 FROM view_storage_views WHERE view_id=? UNION ALL SELECT 1 FROM content_storage WHERE view_id=? LIMIT 1", id, id)) continue;
    ctx.db.run("INSERT INTO content_retired(view_id,expires) VALUES(?,?) ON CONFLICT(view_id) DO UPDATE SET expires=excluded.expires", id, expires);
    changed = true;
  }
  if (changed) arm(ctx);
};

const release = (ctx: OwnerContext, id: string, expires: number) => {
  ctx.storage.transactionSync(() => {
    const { db } = ctx;
    if (expires <= Date.now() && !db.one("SELECT 1 FROM view_index WHERE id=?", id)) {
      if (db.one("SELECT 1 FROM content_storage WHERE view_id=?", id)) {
        db.run("DELETE FROM content_storage WHERE view_id=?", id);
        ctx.jobs.schedule(CONTENT_JOB, Date.now(), null, { id: CONTENT_JOB });
      }
      db.run("DELETE FROM view_storage WHERE view_id=?", id);
      db.run("DELETE FROM view_storage_views WHERE view_id=?", id);
    }
    db.run("DELETE FROM content_retired WHERE view_id=?", id);
  });
};

// An unindexed desktop file can still share the deleted identity. Touch it
// before fetching the pack so a temporary outage cannot expire that alias.
export const useStorage = (ctx: OwnerContext, id: string) => {
  const mark = ctx.db.one<{ expires: number }>("SELECT expires FROM content_retired WHERE view_id=?", id);
  if (!mark) return;
  release(ctx, id, mark.expires);
  if (mark.expires <= Date.now()) ctx.host.runArchive?.(() => ctx.storage.sync());
};

export const retirementDomain = {
  name: "content-retirement",
  migrations: [{
    id: "content.3-retire-storage",
    statements: [
      "CREATE TABLE content_retired(view_id TEXT PRIMARY KEY, expires INTEGER NOT NULL)",
      "CREATE INDEX content_retire_due ON content_retired(expires)",
    ],
  }],
  jobs: {
    [RETIRE]: {
      maxAttempts: Infinity,
      run: (ctx) => {
        const rows = ctx.db.all<{ view_id: string; expires: number }>(
          "SELECT view_id,expires FROM content_retired WHERE expires<=? ORDER BY expires LIMIT 2", Date.now(),
        );
        for (const row of rows) release(ctx, row.view_id, row.expires);
        arm(ctx);
      },
    },
  },
  purge: (ctx) => {
    ctx.jobs.cancel(RETIRE);
    return { pending: false };
  },
} satisfies OwnerDomain;
