import { withTimeout } from "../owner-gate/support.js";
import { archiveRead } from "./archive-read.js";
import { readOwnerState } from "./owner-state.js";
import { staleContent } from "./content-edit.js";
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

const integrity = (problem: string) => {
  console.error(JSON.stringify({ event: "owner_content_integrity_failure", problem }));
  return new RpcError("UNAVAILABLE", "Saved content could not be verified.", {
    reason: "content_integrity", retryable: false,
  });
};

// Do not leave an uncancellable arrayBuffer() accumulating bytes after a
// timeout. Reserve exactly the advertised size and cancel before yielding
// the archive lane. A GET that times out before headers never starts a read.
const download = async (ctx: OwnerContext, pack: Pack) => {
  try {
    const object = await withTimeout(ctx.env.CONVERSATION_ARCHIVE.get(objectKey(ctx, pack)), 10_000, "Saved content GET timed out.");
    if (!object) return "missing";
    if (object.size === 0 || object.size > 8 * 1024 * 1024) {
      await object.body.cancel().catch(() => undefined);
      return "size";
    }
    const reader = object.body.getReader({ mode: "byob" });
    try {
      const response = await withTimeout(reader.readAtLeast(object.size, new Uint8Array(object.size)), 10_000, "Saved content download timed out.");
      if (response.done || response.value.byteLength !== object.size) throw unavailable();
      return response.value;
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  } catch {
    // Network, timeout and R2 service errors tell us nothing about the bytes.
    throw unavailable();
  }
};

const checkedBytes = async (ctx: OwnerContext, pack: Pack, current?: () => boolean): Promise<Uint8Array> => {
  const bytes = await download(ctx, pack);
  // A re-pack or deletion during GET can legitimately remove the old key.
  if (current && !current()) throw unavailable();
  if (typeof bytes === "string") throw integrity(bytes);
  if (digest(bytes) !== pack.sha) throw integrity("digest");
  return bytes;
};

const unpack = (pack: Pack, bytes: Uint8Array) => {
  let records: Content[];
  try {
    records = JSON.parse(new TextDecoder().decode(bytes)) as Content[];
  } catch {
    throw integrity("format");
  }
  if (!Array.isArray(records) || records.length !== pack.count) throw integrity("count");
  return records;
};

// Transfers and compaction already hold the same account archive slot.
export const readPack = async (ctx: OwnerContext, pack: Pack): Promise<Content[]> =>
  unpack(pack, await checkedBytes(ctx, pack));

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
      if (!row.body.source) throw integrity("source");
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

// A large View fills a pack by itself. Restore that checked singleton directly
// from its UTF-8 bytes: do not expand a second copy of source or the nested
// data JSON in JS. Use the generic path above SQLite's binding budget.
const singleton = (ctx: OwnerContext, item: string, pack: Pack, bytes: Uint8Array) => {
  const sql = ctx.storage.sql;
  const restored = sql.exec(
    `WITH doc AS MATERIALIZED (SELECT CAST(? AS TEXT) AS value)
     UPDATE view_index SET source=json_extract(value,'$[0].body.source'),
       data_json=json_extract(value,'$[0].body.data_json'), content_pack=NULL FROM doc
     WHERE id=? AND content_pack=? AND json_array_length(value)=1
       AND json_extract(value,'$[0].kind')='view' AND json_extract(value,'$[0].item')=id
       AND json_type(value,'$[0].body.source')='text' AND length(CAST(json_extract(value,'$[0].body.source') AS BLOB))>0
       AND json_type(value,'$[0].body.data_json') IN ('text','null')
       AND instr(value,'\\u0000')=0 AND instr(value,'\\ud')=0`, bytes, item, pack.id,
  );
  return restored.rowsWritten > 0;
};

// Keep queued readers small. Start the download only when this owner has the
// archive lane. Someone ahead of us may already have restored the snapshot.
const queued = (ctx: OwnerContext, kind: Kind, item: string) => {
  if (location(ctx.db, kind, item) === null) return;
  const generation = readOwnerState(ctx.db).generation;
  return async () => {
    const assertCurrent = () => {
      if (readOwnerState(ctx.db).generation !== generation) throw staleContent();
      ctx.checkEdit?.();
    };
    assertCurrent();
    // Another queued reader can restore the snapshot first. If its View was
    // then permanently deleted, the later reader (or a no-op seed write) is
    // still a fresh use; no subsequent INSERT/UPDATE trigger will run.
    const alreadyWarm = () => { if (kind === "storage") useStorage(ctx, item); };
    const packId = location(ctx.db, kind, item);
    if (packId === null) return alreadyWarm();
    const pack = ctx.db.one<Pack>("SELECT * FROM content_packs WHERE id=?", packId);
    if (purging(ctx, pack?.scope)) throw unavailable();
    if (!pack || pack.pending_until) throw integrity("manifest");
    const bytes = await checkedBytes(ctx, pack, () => {
      assertCurrent();
      return location(ctx.db, kind, item) === packId && !purging(ctx, pack.scope);
    });
    assertCurrent();
    if (purging(ctx, pack.scope)) throw unavailable();
    const current = location(ctx.db, kind, item);
    if (current === null) return alreadyWarm();
    if (current !== packId) throw unavailable();
    const direct = pack.count === 1 && kind === "view" && bytes.length <= 1_800_000 &&
      ctx.storage.transactionSync(() => singleton(ctx, item, pack, bytes));
    if (!direct) {
      const found = unpack(pack, bytes).find((entry) => entry.kind === kind && entry.item === item);
      if (!found) throw integrity("member");
      ctx.storage.transactionSync(() => restore(ctx, found));
    }
    // Release the R2 backing store before materializing the Live response.
    (bytes.buffer as ArrayBuffer & { transfer?: (size: number) => ArrayBuffer }).transfer?.(0);
    // Live reads run outside the alarm drain. Re-arm cleanup queued by detaching.
    ctx.host.runArchive?.(() => ctx.storage.sync());
  };
};

export const warmContent = (ctx: OwnerContext, kind: Kind, item: string) => {
  const work = queued(ctx, kind, item);
  if (work) return archiveRead(ctx.db, work);
};

export const contentRead = (name: string) => name === "viewIndex.get" || name === "viewIndex.data" || name === "viewStorage.get";

export const pendingContent = (ctx: OwnerContext, name: string, raw: unknown) => {
  if (!raw || typeof raw !== "object") return;
  ctx.checkEdit?.();
  const args = raw as Record<string, unknown>;
  if (name === "viewIndex.get" || name === "viewIndex.data") {
    if (typeof args.id === "string") return queued(ctx, "view", args.id);
  } else if (name === "viewIndex.record" || name === "viewIndex.setData") {
    if (typeof args.conversationId === "string" && typeof args.slug === "string") {
      if (purging(ctx, args.conversationId)) throw unavailable();
      if (name === "viewIndex.record") useStorage(ctx, `${args.conversationId}/${args.slug}`);
      return queued(ctx, "view", `${args.conversationId}/${args.slug}`);
    }
  } else if (name === "viewStorage.get" || name === "viewStorage.write") {
    if (typeof args.viewId === "string") {
      if (name === "viewStorage.write" && purging(ctx, args.viewId.split("/")[0])) throw unavailable();
      if (name === "viewStorage.get") useStorage(ctx, args.viewId);
      return queued(ctx, "storage", args.viewId);
    }
  } else if (typeof args.scheduleId === "string" && ["schedules.get", "schedules.tool", "schedules.update", "schedules.remove", "schedules.runNow"].includes(name)) {
    // Validation can call a device, and a resumed task may need its dormant
    // endpoints first. Don't evict the row while those calls are in flight.
    if (ctx.db.one("SELECT 1 FROM content_hot WHERE kind='schedule' AND item=? AND due<=?", args.scheduleId, ctx.now)) {
      ctx.db.run("UPDATE content_hot SET due=? WHERE kind='schedule' AND item=?", ctx.now + 3_600_000, args.scheduleId);
    }
    return queued(ctx, "schedule", args.scheduleId);
  }
};

export const prepareContent = (ctx: OwnerContext, name: string, raw: unknown) => {
  const work = pendingContent(ctx, name, raw);
  if (work) return archiveRead(ctx.db, work);
};
