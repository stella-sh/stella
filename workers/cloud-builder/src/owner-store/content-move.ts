import { PACK_WAIT, sources } from "./content-format.js";
import { writePack } from "./content-packs.js";
import { purging, type Content, type Kind, type StorageKey } from "./content-reader.js";
import type { OwnerContext } from "./registry.js";

const PAGE = 64;
const BYTES = 768 * 1024;
const MAX_KEYS = 1_000;
type Claim = { ticket: number; kind: Kind; item: string; scope: string; due: number };

const scan = (ctx: OwnerContext) => {
  const { db } = ctx;
  const cursor = db.one<{ kind: Kind; cursor: number }>("SELECT kind,cursor FROM content_scan ORDER BY rowid LIMIT 1");
  if (!cursor) return;
  const { kind, cursor: start } = cursor;
  const { table, id, ready, group, age } = sources[kind];
  const last = db.one<{ last: number | null }>(
    `SELECT max(n) AS last FROM (SELECT rowid AS n FROM ${table} WHERE rowid>? ORDER BY rowid LIMIT ${PAGE})`, start,
  )?.last;
  if (last == null) {
    db.run("DELETE FROM content_scan WHERE kind=?", kind);
    return;
  }
  const timestamp = kind === "view" ? "max(updated_at,coalesce(data_at,0))" : "updated_at";
  ctx.storage.transactionSync(() => {
    if (kind === "view") {
      db.run(`INSERT INTO view_names(slug,conversation_id)
              SELECT slug,conversation_id FROM view_index WHERE rowid>? AND rowid<=? ON CONFLICT DO NOTHING`, start, last);
    }
    db.run(`INSERT INTO content_hot(kind,item,scope,due)
              SELECT ?,${id},${group},min(?,${timestamp})+? FROM ${table}
              WHERE rowid>? AND rowid<=? AND ${ready} ON CONFLICT(kind,item) DO NOTHING`,
      kind, ctx.now, age, start, last);
    db.run("UPDATE content_scan SET cursor=? WHERE kind=?", last, kind);
  });
};

const load = (ctx: OwnerContext, claim: Claim): Content | null => {
  const { kind, item } = claim;
  const { db } = ctx;
  switch (kind) {
    case "view": {
      const view = db.one<{ source: string; data_json: string | null }>(
        "SELECT source,data_json FROM view_index WHERE id=? AND content_pack IS NULL", item,
      );
      return view?.source ? { kind, item, body: view } : null;
    }
    case "storage": {
      const head = db.one<{ seq: number; bytes: number; keys: number; updated_at: number }>(
        "SELECT seq,bytes,keys,updated_at FROM view_storage_views WHERE view_id=?", item,
      );
      if (!head) return null;
      const entries = db.all<StorageKey>(
        "SELECT key,value,bytes,seq,updated_at FROM view_storage WHERE view_id=? ORDER BY rowid", item,
      );
      return { kind, item, body: { ...head, entries } };
    }
    case "schedule": {
      const done = db.one<Extract<Content, {kind: "schedule"}>["body"]>(
        `SELECT * FROM schedules WHERE schedule_id=? AND status='done' AND run_state='armed'
          AND active_fire_id IS NULL AND retry_of IS NULL AND claim_fire_id IS NULL`, item,
      );
      return done ? { kind, item, body: done } : null;
    }
  }
};

const savePointer = (sql: SqlStorage, entry: Content, pack: number) => {
  switch (entry.kind) {
    case "view":
      // An UPDATE leaves sparse leaf pages. Reinsert the short row at the
      // end of the B-tree so successive migrations share the same pages.
      {
        const row = sql.exec(
          `SELECT id,conversation_id,slug,file_path,title,icon,version,created_at,updated_at,removed_at,kind,agent_kind,data_at
             FROM view_index WHERE id=? AND content_pack IS NULL`, entry.item,
        ).one();
        sql.exec("DELETE FROM view_index WHERE id=?", entry.item);
        sql.exec(
          `INSERT INTO view_index(id,conversation_id,slug,file_path,title,icon,version,created_at,updated_at,removed_at,kind,agent_kind,data_at,source,content_pack)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'',?)`,
          row.id!, row.conversation_id!, row.slug!, row.file_path!, row.title!, row.icon!, row.version!, row.created_at!,
          row.updated_at!, row.removed_at!, row.kind!, row.agent_kind!, row.data_at!, pack,
        );
      }
      break;
    case "storage":
      sql.exec("INSERT INTO content_storage(view_id,pack) VALUES(?,?)", entry.item, pack);
      sql.exec("DELETE FROM view_storage WHERE view_id=?", entry.item);
      sql.exec("DELETE FROM view_storage_views WHERE view_id=?", entry.item);
      break;
    case "schedule":
      sql.exec("INSERT INTO content_schedules(schedule_id,pack) VALUES(?,?)", entry.item, pack);
      sql.exec("DELETE FROM schedules WHERE schedule_id=?", entry.item);
      break;
  }
};

const dependencies = (ctx: OwnerContext, ids: string[]) => {
  const page = JSON.stringify(ids);
  return new Set(ctx.db.all<{ id: string }>(
    `SELECT DISTINCT schedule_id AS id FROM schedule_runs WHERE schedule_id IN (SELECT value FROM json_each(?))
     UNION SELECT json_extract(payload,'$.scheduleId') FROM owner_jobs
       WHERE kind IN ('schedules.tellFailed','schedules.fire') AND json_extract(payload,'$.scheduleId') IN (SELECT value FROM json_each(?))`,
    page, page,
  ).map(({ id }) => id));
};

export const moveContent = async (ctx: OwnerContext) => {
  const { db } = ctx;
  const first = db.one<Claim>("SELECT * FROM content_hot WHERE due<=? ORDER BY due LIMIT 1", ctx.now);
  if (!first || first.due + PACK_WAIT > ctx.now) {
    scan(ctx);
    return;
  }
  const claims = db.all<Claim>(
    `SELECT * FROM content_hot WHERE scope=? AND due<=? ORDER BY due LIMIT ${PAGE}`, first.scope, ctx.now,
  );
  const blocked = first.scope ? null : dependencies(ctx, claims.map((claim) => claim.item));
  const page: Content[] = [];
  const tickets: number[] = [];
  let size = 0;
  let keys = 0;
  if (purging(ctx, first.scope)) {
    db.run("UPDATE content_hot SET due=? WHERE ticket=?", ctx.now + 60_000, first.ticket);
    return;
  }
  for (const claim of claims) {
    const entry = blocked?.has(claim.item) ? null : load(ctx, claim);
    if (!entry) {
      db.run("UPDATE content_hot SET due=? WHERE ticket=?", ctx.now + 3_600_000, claim.ticket);
      continue;
    }
    const bytes = new TextEncoder().encode(JSON.stringify(entry)).byteLength;
    const count = entry.kind === "storage" ? entry.body.entries.length : 0;
    if (page.length && (size + bytes > BYTES || keys + count > MAX_KEYS)) break;
    size += bytes;
    keys += count;
    page.push(entry);
    tickets.push(claim.ticket);
    if (size >= BYTES || keys >= MAX_KEYS) break;
  }
  if (!page.length) return;
  await writePack(ctx, first.scope, page, (next) => {
    const valid = db.one<{ n: number }>("SELECT count(*) AS n FROM content_hot WHERE ticket IN (SELECT value FROM json_each(?)) AND due<=?", JSON.stringify(tickets), ctx.now);
    if (valid?.n !== page.length) return false;
    for (const entry of page) savePointer(ctx.storage.sql, entry, next);
    return true;
  });
};
