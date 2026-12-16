import { useStorage } from "./content-retirement.js";
import { createHash } from "node:crypto";
import { RpcError } from "./errors.js";
import type { OwnerContext, OwnerDbReader } from "./registry.js";

export type StorageKey = { key: string; value: string | null; bytes: number; seq: number; updated_at: number };
type Storage = { seq: number; bytes: number; keys: number; updated_at: number; entries: StorageKey[] };
type View = { source: string; data_json: string | null };
type Schedule = Record<string, string | number | null> & { schedule_id: string; status: "done" };
export type Content =
  | { kind: "view"; item: string; body: View }
  | { kind: "storage"; item: string; body: Storage }
  | { kind: "schedule"; item: string; body: Schedule };
export type Kind = Content["kind"];
export type Pack = { id: number; scope: string; ref: string; sha: string; count: number; remaining: number; pending_until: number };

export const unavailable = () => new RpcError("UNAVAILABLE", "Saved content is temporarily unavailable. Try again.", {
  reason: "content_unavailable", retryable: true, retryAfterMs: 2_000,
});

export const digest = (input: string | Uint8Array) => createHash("sha256").update(input).digest("hex");
export const prefix = (ctx: OwnerContext, scope?: string) =>
  `owner-content/v1/${digest(ctx.ownerId)}/` + (scope === undefined ? "" : `${digest(scope)}/`);
export const objectKey = (ctx: OwnerContext, pack: Pack) => prefix(ctx, pack.scope) + pack.ref;
export const purging = (ctx: OwnerContext, scope?: string) =>
  !!ctx.db.one("SELECT 1 FROM owner_state WHERE closed=1 OR purge_mode IS NOT NULL") ||
  (!!scope && !!ctx.db.one("SELECT 1 FROM conversations WHERE conversation_id=? AND deleted_at IS NOT NULL", scope));

const fetchPack = async (ctx: OwnerContext, pack: Pack): Promise<Content[]> => {
  try {
    const object = await ctx.env.CONVERSATION_ARCHIVE.get(objectKey(ctx, pack));
    if (!object || object.size > 8 * 1024 * 1024) throw unavailable();
    const bytes = new Uint8Array(await object.arrayBuffer());
    if (digest(bytes) !== pack.sha) throw unavailable();
    const records = JSON.parse(new TextDecoder().decode(bytes)) as Content[];
    if (!Array.isArray(records) || records.length !== pack.count) throw unavailable();
    return records;
  } catch {
    throw unavailable();
  }
};

// A View, its data and its storage often arrive as simultaneous Live
// subscriptions. Share the one verified download, never retain it afterwards.
export const readPack = async (ctx: OwnerContext, pack: Pack): Promise<Content[]> => {
  const key = "content.get:" + pack.ref;
  const memory = ctx.db.memory;
  const current = memory?.get(key) as Promise<Content[]> | undefined;
  if (current) return current;
  const pending = fetchPack(ctx, pack);
  memory?.set(key, pending);
  try {
    return await pending;
  } finally {
    memory?.delete(key);
  }
};

const lookup = {
  view: "SELECT content_pack AS pack FROM view_index WHERE id=?",
  storage: "SELECT pack FROM content_storage WHERE view_id=?",
  schedule: "SELECT pack FROM content_schedules WHERE schedule_id=?",
};
export const location = (db: OwnerDbReader, kind: Kind, id: string): number | null =>
  db.one<{ pack: number | null }>(lookup[kind], id)?.pack ?? null;

// Physical changes never invalidate Live's logical value. Never await between
// validating the pointer and restoring the row, including its storage tombstones.
const restore = (ctx: OwnerContext, row: Content) => {
  const sql = ctx.storage.sql;
  switch (row.kind) {
    case "view":
      if (!row.body.source) throw unavailable();
      sql.exec("UPDATE view_index SET source=?, data_json=?, content_pack=NULL WHERE id=?", row.body.source, row.body.data_json, row.item);
      break;
    case "storage": {
      const { seq, bytes, keys, updated_at, entries } = row.body;
      sql.exec("INSERT INTO view_storage_views(view_id,seq,bytes,keys,updated_at) VALUES(?,?,?,?,?)", row.item, seq, bytes, keys, updated_at);
      for (let at = 0; at < entries.length; at += 16) {
        const page = entries.slice(at, at + 16);
        // sql-binds: up to 16 rows times six columns, at most 96.
        const values = page.map(() => "(?,?,?,?,?,?)").join(",");
        sql.exec(`INSERT INTO view_storage(view_id,key,value,bytes,seq,updated_at) VALUES ${values}`,
          ...page.flatMap((entry) => [row.item, entry.key, entry.value, entry.bytes, entry.seq, entry.updated_at]));
      }
      sql.exec("DELETE FROM content_storage WHERE view_id=?", row.item);
      break;
    }
    case "schedule": {
      const values = row.body;
      const columns = Object.keys(values);
      // sql-binds: restore one schedule row, checked at most 100 columns.
      if (columns.length > 100 || values.schedule_id !== row.item || values.status !== "done" || columns.some((key) => !/^[a-z_]+$/u.test(key))) throw unavailable();
      sql.exec(`INSERT INTO schedules(${columns.join(",")}) VALUES(${columns.map(() => "?").join(",")})`, ...columns.map((key) => values[key]!));
      sql.exec("DELETE FROM content_schedules WHERE schedule_id=?", row.item);
    }
  }
};

const hydrate = async (ctx: OwnerContext, kind: Kind, item: string, packId: number): Promise<void> => {
  const pack = ctx.db.one<Pack>("SELECT * FROM content_packs WHERE id=?", packId);
  if (!pack || pack.pending_until || purging(ctx, pack.scope)) throw unavailable();
  const entries = await readPack(ctx, pack);
  const found = entries.find((entry) => entry.kind === kind && entry.item === item);
  if (!found || purging(ctx, pack.scope)) throw unavailable();
  const current = location(ctx.db, kind, item);
  if (current === null) return;
  if (current !== packId) throw unavailable();
  ctx.storage.transactionSync(() => restore(ctx, found));
  // Live reads run outside the alarm drain. Re-arm the cleanup that the detach trigger just queued.
  ctx.host.runArchive?.(() => ctx.storage.sync());
};

export const warmContent = (ctx: OwnerContext, kind: Kind, item: string): Promise<void> | undefined => {
  const id = location(ctx.db, kind, item);
  return id === null ? undefined : hydrate(ctx, kind, item, id);
};

export const contentRead = (name: string) => name === "viewIndex.get" || name === "viewIndex.data" || name === "viewStorage.get";

export const prepareContent = (ctx: OwnerContext, name: string, raw: unknown): Promise<void> | undefined => {
  if (!raw || typeof raw !== "object") return;
  const args = raw as Record<string, unknown>;
  if (name === "viewIndex.get" || name === "viewIndex.data") {
    if (typeof args.id === "string") return warmContent(ctx, "view", args.id);
  } else if (name === "viewIndex.record" || name === "viewIndex.setData") {
    if (typeof args.conversationId === "string" && typeof args.slug === "string") {
      if (purging(ctx, args.conversationId)) throw unavailable();
      if (name === "viewIndex.record") useStorage(ctx, `${args.conversationId}/${args.slug}`);
      return warmContent(ctx, "view", `${args.conversationId}/${args.slug}`);
    }
  } else if (name === "viewStorage.get" || name === "viewStorage.write") {
    if (typeof args.viewId === "string") {
      if (name === "viewStorage.write" && purging(ctx, args.viewId.split("/")[0])) throw unavailable();
      useStorage(ctx, args.viewId);
      return warmContent(ctx, "storage", args.viewId);
    }
  } else if (typeof args.scheduleId === "string" && ["schedules.get", "schedules.tool", "schedules.update", "schedules.remove", "schedules.runNow"].includes(name)) {
    // Validation can call a device, and a resumed task may need its dormant
    // endpoints first. Don't evict the row while those calls are in flight.
    if (ctx.db.one("SELECT 1 FROM content_hot WHERE kind='schedule' AND item=? AND due<=?", args.scheduleId, ctx.now)) {
      ctx.db.run("UPDATE content_hot SET due=? WHERE kind='schedule' AND item=?", ctx.now + 3_600_000, args.scheduleId);
    }
    return warmContent(ctx, "schedule", args.scheduleId);
  }
};
