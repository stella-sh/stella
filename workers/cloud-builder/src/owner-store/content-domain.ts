import { REOPEN, recovery, reopen } from "./content-live.js";
import { readOwnerState } from "./owner-state.js";
import { moveContent } from "./content-move.js";
import { CONTENT_ACTIVE, CONTENT_JOB, PACK_WAIT, contentMigrations } from "./content-format.js";
import { collectPack, erasePacks } from "./content-packs.js";
import { purging } from "./content-reader.js";
import type { OwnerContext, OwnerDomain } from "./registry.js";

const SLOT = "owner.archiveWorking";
const later = (ctx: OwnerContext, at: number) => ctx.jobs.schedule(CONTENT_JOB, at, null, { id: CONTENT_JOB });

const sweep = async (ctx: OwnerContext) => {
  const { db } = ctx;
  if (db.memory?.has(SLOT)) {
    later(ctx, Date.now() + 5_000);
    return;
  }
  db.memory?.set(SLOT, CONTENT_JOB);
  try {
    const now = Date.now();
    const cleanup = db.one<{ pack: number; due: number }>("SELECT pack,due FROM content_cleanup ORDER BY due LIMIT 1");
    if (cleanup && cleanup.due <= now) await collectPack(ctx, cleanup.pack);
    else if (CONTENT_ACTIVE) await moveContent(ctx);
    if (purging(ctx)) return;
    const next = db.one<{ due: number }>("SELECT due FROM content_cleanup ORDER BY due LIMIT 1");
    const due = db.one<{ due: number }>("SELECT due FROM content_hot ORDER BY due LIMIT 1");
    const migration = db.one("SELECT 1 FROM content_scan LIMIT 1");
    const writing = migration || due ? CONTENT_ACTIVE ? (migration ? now : due!.due + PACK_WAIT) : now + 3_600_000 : Infinity;
    const at = Math.min(next?.due ?? Infinity, writing);
    if (Number.isFinite(at)) later(ctx, Math.min(now + 3_600_000, Math.max(now + 1_000, at)));
    else ctx.jobs.cancel(CONTENT_JOB);
  } finally {
    db.memory?.delete(SLOT);
  }
};

const run = (ctx: OwnerContext) => {
  if (purging(ctx)) return;
  if (!ctx.host.runArchive) return sweep(ctx);
  later(ctx, Date.now() + 60_000);
  ctx.host.runArchive(() => sweep(ctx));
};

const scoped = [
  ["view_storage", "view_id"], ["view_storage_views", "view_id"], ["content_storage", "view_id"],
  ["content_retired", "view_id"], ["view_helpers", "id"], ["view_purged", "id"], ["view_index", "id"],
] as const;

// IDs are conversation/slug with ASCII components. The next byte after '/'
// gives an indexed half-open range, even for IDs containing '_' or '.'.
const drain = async (ctx: OwnerContext, current: () => boolean, scope?: string): Promise<boolean> => {
  const { db } = ctx;
  const start = Date.now();
  const args = scope ? [scope + "/", scope + "0"] : [];
  const tables = scope ? scoped : [...scoped, ["content_schedules", "schedule_id"], ["content_hot", "ticket"], ["content_scan", "kind"]] as const;
  for (const [table, col] of tables) {
    const condition = scope ? `WHERE ${col}>=? AND ${col}<?` : "";
    const key = table === "view_storage" ? "rowid" : col;
    const remove = `DELETE FROM ${table} WHERE ${key} IN (SELECT ${key} FROM ${table} ${condition} LIMIT 128)`;
    for (;;) {
      if (!current()) return true;
      db.run(remove, ...args);
      if (!db.one("SELECT 1 WHERE changes()>0")) break;
      if (Date.now() - start > 250) return true;
      await scheduler.wait(0);
    }
  }
  return false;
};

export const eraseConversationContent = async (ctx: OwnerContext, id: string, current: () => boolean) =>
  await drain(ctx, current, id) || !current()
    ? { pending: true, progressed: true }
    : erasePacks(ctx, current, id);

export const contentDomain = {
  name: "content",
  migrations: [...contentMigrations, recovery],
  jobs: { [CONTENT_JOB]: { run, maxAttempts: Infinity }, [REOPEN]: reopen },
  purge: async (ctx, mode) => {
    ctx.jobs.cancel(CONTENT_JOB);
    ctx.jobs.cancel(REOPEN);
    ctx.storage.sql.exec("DELETE FROM content_live_wait");
    const request = readOwnerState(ctx.db).purge?.requestId;
    const current = () => request === readOwnerState(ctx.db).purge?.requestId;
    if (mode === "reset" && await drain(ctx, current)) return { pending: true, progressed: true };
    return erasePacks(ctx, current);
  },
} satisfies OwnerDomain;
