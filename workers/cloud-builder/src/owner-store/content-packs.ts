import { CONTENT_JOB } from "./content-format.js";
import {
  digest, location, objectKey, prefix, purging, readPack, unavailable,
  type Content, type Pack,
} from "./content-reader.js";
import type { OwnerContext } from "./registry.js";

const PUT_GRACE = 15 * 60_000;
const WRITING = "content.writing";

export const writePack = async (
  ctx: OwnerContext, scope: string, entries: Content[], publish: (pack: number) => boolean,
): Promise<boolean> => {
  if (purging(ctx, scope)) return false;
  const text = JSON.stringify(entries);
  const sql = ctx.storage.sql;
  const pending = Date.now() + PUT_GRACE;
  // The cleanup record predates the PUT. A retry after losing the isolate
  // cannot leave untracked bytes, or mistake an unfinished upload for a route.
  const pack = ctx.storage.transactionSync(() => {
    const row = sql.exec<Pack>(
      "INSERT INTO content_packs(scope,ref,sha,count,remaining,pending_until) VALUES(?,?,?,?,?,?) RETURNING *",
      scope, crypto.randomUUID(), digest(text), entries.length, entries.length, pending,
    ).one();
    sql.exec("INSERT INTO content_cleanup(pack,due) VALUES(?,?)", row.id, pending);
    return row;
  });
  ctx.db.memory?.set(WRITING, scope);
  try {
    await ctx.env.CONVERSATION_ARCHIVE.put(objectKey(ctx, pack), text);
    const verified = await readPack(ctx, pack);
    if (verified.length !== entries.length) throw unavailable();
    return ctx.storage.transactionSync(() => {
      if (!ctx.db.one("SELECT 1 FROM content_packs WHERE id=? AND ref=? AND pending_until>?", pack.id, pack.ref, Date.now())) return false;
      sql.exec("UPDATE content_packs SET pending_until=0 WHERE id=?", pack.id);
      if (purging(ctx, scope) || !publish(pack.id)) {
        sql.exec("UPDATE content_cleanup SET due=0 WHERE pack=?", pack.id);
        sql.exec("UPDATE content_packs SET remaining=0 WHERE id=?", pack.id);
        return false;
      }
      sql.exec("DELETE FROM content_cleanup WHERE pack=?", pack.id);
      return true;
    });
  } finally {
    ctx.db.memory?.delete(WRITING);
  }
};

const redirect = {
  view: "UPDATE view_index SET content_pack=? WHERE id=? AND content_pack=?",
  storage: "UPDATE content_storage SET pack=? WHERE view_id=? AND pack=?",
  schedule: "UPDATE content_schedules SET pack=? WHERE schedule_id=? AND pack=?",
};

export const collectPack = async (ctx: OwnerContext, id: number): Promise<void> => {
  const { db } = ctx;
  const pack = db.one<Pack>("SELECT * FROM content_packs WHERE id=?", id);
  if (pack) {
    if (purging(ctx, pack.scope)) {
      db.run("UPDATE content_cleanup SET due=? WHERE pack=?", Date.now() + 60_000, id);
      return;
    }
    if (pack.pending_until > Date.now()) return;
    if (!pack.pending_until && pack.count > 0 && pack.remaining > 0) {
      const entries = await readPack(ctx, pack);
      const live = entries.filter(({ kind, item }) => location(db, kind, item) === id);
      if (live.length && !await writePack(ctx, pack.scope, live, (next) => {
        if (live.some(({kind, item}) => location(db, kind, item) !== id)) return false;
        for (const {kind, item} of live) ctx.storage.sql.exec(redirect[kind], next, item, id);
        return true;
      })) return;
    }
    if (db.one("SELECT 1 FROM content_packs WHERE id=? AND pending_until=0 AND remaining>0 AND count>0", id)) throw unavailable();
    const bucket = ctx.env.CONVERSATION_ARCHIVE;
    const key = objectKey(ctx, pack);
    await bucket.delete(key);
    if (await bucket.head(key)) throw unavailable();
  }
  ctx.storage.transactionSync(() => {
    db.run("DELETE FROM content_packs WHERE id=?", id);
    db.run("DELETE FROM content_cleanup WHERE pack=?", id);
  });
};

// The caller owns the account or conversation fence. Sweep even with no
// manifests: a previous invocation could have died after the object write.
const unavailableDuringErase = { pending: true, progressed: false };
const erasePass = async (ctx: OwnerContext, current: () => boolean, scope?: string) => {
  const { db } = ctx;
  if (scope === undefined) ctx.jobs.cancel(CONTENT_JOB);
  if (db.memory?.has(WRITING) && (scope === undefined || db.memory.get(WRITING) === scope)) return unavailableDuringErase;
  const condition = scope === undefined ? "" : " AND scope=?";
  const args = scope === undefined ? [] : [scope];
  if (db.one(`SELECT 1 FROM content_packs WHERE pending_until>?${condition} LIMIT 1`, Date.now(), ...args)) return unavailableDuringErase;
  const bucket = ctx.env.CONVERSATION_ARCHIVE;
  const list = () => bucket.list({ prefix: prefix(ctx, scope), limit: 512 });
  const page = await list();
  if (!current()) return unavailableDuringErase;
  if (page.objects.length) {
    const keys = new Set(page.objects.map(({ key }) => key));
    await bucket.delete([...keys]);
    const check = await list();
    if (check.truncated || check.objects.length) {
      const left = check.objects.filter(({ key }) => keys.has(key));
      return { pending: true, progressed: left.length < keys.size };
    }
  } else if (page.truncated) return unavailableDuringErase;
  if (!current()) return unavailableDuringErase;
  const ids = `SELECT id FROM content_packs WHERE 1=1${condition} LIMIT 512`;
  ctx.storage.transactionSync(() => {
    db.run(`DELETE FROM content_cleanup WHERE pack IN (${ids})`, ...args);
    db.run(`DELETE FROM content_packs WHERE id IN (${ids})`, ...args);
  });
  const pending = !!db.one(`SELECT 1 FROM content_packs WHERE 1=1${condition} LIMIT 1`, ...args);
  return { pending, progressed: pending };
};

export const erasePacks = async (ctx: OwnerContext, current: () => boolean, scope?: string) => {
  try {
    return await erasePass(ctx, current, scope);
  } catch {
    return unavailableDuringErase;
  }
};
