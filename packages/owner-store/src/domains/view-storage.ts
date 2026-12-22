import {
  VIEW_STORAGE_LIMITS,
  type ViewSaved,
  type ViewSavedArgs,
  type ViewStorageState,
  type ViewStorageWrite,
  type ViewStorageWritten,
} from "@stella/contracts/backend/view-storage";
import { array, boolean, json, number, object, optional, string } from "../args.js";
import { findViewBySlug } from "./view-index.js";
import { RpcError } from "../errors.js";
import { enforceOwnerRateLimit } from "../rate-limit.js";
import type { CoreDomain, OwnerCoreContext as OwnerContext, OwnerDb, OwnerDbReader } from "../core.js";

export const VIEW_STORAGE_MIGRATION = {
  id: "viewStorage.1-init",
  statements: [
    `CREATE TABLE view_storage (
       view_id TEXT NOT NULL,
       key TEXT NOT NULL,
       value TEXT,
       bytes INTEGER NOT NULL,
       seq INTEGER NOT NULL,
       updated_at INTEGER NOT NULL,
       PRIMARY KEY (view_id, key)
     )`,
    `CREATE TABLE view_storage_views (
       view_id TEXT PRIMARY KEY,
       seq INTEGER NOT NULL,
       bytes INTEGER NOT NULL,
       keys INTEGER NOT NULL,
       updated_at INTEGER NOT NULL
     )`,
  ],
};

const VIEW_ID_PATTERN = /^[\w.:-]{1,160}\/[\w.-]{1,128}$/u;
const WRITE_RATE = { count: 1800, windowMs: 60_000 };
const MAX_TOMBSTONES = 500;

const encoder = new TextEncoder();
const byteLength = (text: string) => encoder.encode(text).length;

const change = object({
  key: string({ min: 1, max: VIEW_STORAGE_LIMITS.maxKeyLength }),
  value: json({ maxBytes: VIEW_STORAGE_LIMITS.maxViewBytes * 2 }),
  seen: optional(number({ min: 0, int: true })),
});
const changes = array(change, { max: VIEW_STORAGE_LIMITS.maxChanges });
const viewId = string({ min: 3, max: VIEW_STORAGE_LIMITS.maxViewIdLength, pattern: VIEW_ID_PATTERN });

const parseWrite = object({
  viewId,
  clear: optional(boolean()),
  changes,
  seed: optional(changes),
  owner: optional(string({ min: 1, max: 200 })),
});

const parseSaved = object({
  conversationId: string({ min: 1, max: 160, pattern: /^[\w.:-]+$/u }),
  slug: string({ min: 1, max: 128, pattern: /^[\w.-]+$/u }),
  changes: optional(changes),
});

type Row = { key: string; value: string | null; bytes: number; seq: number };

export const readViewStorage = (db: OwnerDbReader, id: string, owner: string): ViewStorageState => {
  const head = db.one<{ seq: number }>("SELECT seq FROM view_storage_views WHERE view_id = ?", id);
  const values: Record<string, unknown> = {};
  for (const row of db.all<{ key: string; value: string }>(
    "SELECT key, value FROM view_storage WHERE view_id = ? AND value IS NOT NULL",
    id,
  )) {
    try {
      values[row.key] = JSON.parse(row.value);
    } catch {
      // A row is written only from parsed JSON; nothing to show for one that isn't.
    }
  }
  return { viewId: id, seq: head?.seq ?? 0, values, owner, merges: true };
};

const parsed = (value: string | null): unknown => {
  try {
    return value === null ? null : JSON.parse(value);
  } catch {
    return null;
  }
};

const encode = (value: unknown): string | null =>
  value === null || value === undefined ? null : JSON.stringify(value);

const writeViewStorage = (ctx: OwnerContext, args: ViewStorageWrite): ViewStorageWritten => {
  if (args.owner !== undefined && args.owner !== ctx.ownerId) {
    throw new RpcError("CONFLICT", "This view's values belong to another account.", { reason: "view_storage_wrong_account", retryable: true });
  }
  enforceOwnerRateLimit(ctx.db, ctx.now, "viewStorage.write", WRITE_RATE, "Too many view storage writes. Please wait a moment.");
  return applyViewStorageWrite(ctx, args);
};

export const applyViewStorageWrite = (ctx: OwnerContext, args: ViewStorageWrite): ViewStorageWritten => {
  const apply = (): ViewStorageWritten => {
    const { db } = ctx;
    const rows = new Map(
      db
        .all<Row>("SELECT key, value, bytes, seq FROM view_storage WHERE view_id = ?", args.viewId)
        .map((row) => [row.key, row]),
    );
    const next = new Map<string, string | null>();
    if (args.clear) {
      for (const [key, row] of rows) if (row.value !== null) next.set(key, null);
    }
    for (const entry of args.seed ?? []) {
      if (!rows.has(entry.key) && !next.has(entry.key)) next.set(entry.key, encode(entry.value));
    }
    const conflicts: { key: string; value: unknown }[] = [];
    for (const entry of args.changes) {
      const row = rows.get(entry.key);
      const value = encode(entry.value);
      if (!args.clear && entry.seen !== undefined && row && row.seq > entry.seen) conflicts.push({ key: entry.key, value: parsed(row.value) });
      else next.set(entry.key, value);
    }
    const left = conflicts.length > 0 ? { conflicts } : {};
    if (next.size === 0) {
      const head = db.one<{ seq: number }>("SELECT seq FROM view_storage_views WHERE view_id = ?", args.viewId);
      return { seq: head?.seq ?? 0, owner: ctx.ownerId, ...left };
    }

    let bytes = 0;
    let keys = 0;
    for (const [key, row] of rows) {
      if (next.has(key) || row.value === null) continue;
      bytes += row.bytes;
      keys += 1;
    }
    const sized = new Map<string, { text: string | null; bytes: number }>();
    for (const [key, text] of next) {
      const size = text === null ? 0 : byteLength(key) + byteLength(text);
      sized.set(key, { text, bytes: size });
      if (text !== null) {
        bytes += size;
        keys += 1;
      }
    }
    if (bytes > VIEW_STORAGE_LIMITS.maxViewBytes) {
      throw new RpcError(
        "BAD_REQUEST",
        `A view keeps at most ${VIEW_STORAGE_LIMITS.maxViewBytes / 1024} KB of storage; this write would make it ${Math.ceil(bytes / 1024)} KB.`,
        { reason: "view_storage_full" },
      );
    }
    if (keys > VIEW_STORAGE_LIMITS.maxKeys) {
      throw new RpcError("BAD_REQUEST", `A view keeps at most ${VIEW_STORAGE_LIMITS.maxKeys} storage keys.`, {
        reason: "view_storage_full",
      });
    }

    const head = db.one<{ seq: number }>("SELECT seq FROM view_storage_views WHERE view_id = ?", args.viewId);
    const seq = (head?.seq ?? 0) + 1;
    for (const [key, entry] of sized) {
      db.run(
        `INSERT INTO view_storage (view_id, key, value, bytes, seq, updated_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (view_id, key) DO UPDATE SET
           value = excluded.value, bytes = excluded.bytes, seq = excluded.seq, updated_at = excluded.updated_at`,
        args.viewId,
        key,
        entry.text,
        entry.bytes,
        seq,
        ctx.now,
      );
    }
    db.run(
      `INSERT INTO view_storage_views (view_id, seq, bytes, keys, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (view_id) DO UPDATE SET
         seq = excluded.seq, bytes = excluded.bytes, keys = excluded.keys, updated_at = excluded.updated_at`,
      args.viewId,
      seq,
      bytes,
      keys,
      ctx.now,
    );
    const tombstones =
      db.one<{ n: number }>("SELECT COUNT(*) AS n FROM view_storage WHERE view_id = ? AND value IS NULL", args.viewId)?.n ?? 0;
    if (tombstones > MAX_TOMBSTONES) {
      db.run(
        `DELETE FROM view_storage WHERE view_id = ? AND key IN (
           SELECT key FROM view_storage WHERE view_id = ? AND value IS NULL ORDER BY seq LIMIT ?
         )`,
        args.viewId,
        args.viewId,
        tombstones - MAX_TOMBSTONES,
      );
    }
    return { seq, owner: ctx.ownerId, ...left };
  };
  return ctx.db.transaction ? ctx.db.transaction(apply) : apply();
};

/** What the App or View with this slug has saved, after applying `changes`. A change that lost to a newer one is named, not applied. */
export const savedViewValues = (ctx: OwnerContext, args: ViewSavedArgs): ViewSaved => {
  const found = findViewBySlug(ctx.db, args);
  const written = args.changes?.length ? writeViewStorage(ctx, { viewId: found.id, changes: args.changes }) : null;
  const { seq, values } = readViewStorage(ctx.db, found.id, ctx.ownerId);
  return { viewId: found.id, title: found.title, kind: found.kind, seq, values, ...(written?.conflicts ? { conflicts: written.conflicts.map((entry) => entry.key) } : {}) };
};

export const parseViewSavedArgs = parseSaved as (value: unknown) => ViewSavedArgs;

export const deleteConversationViewStorage = (db: OwnerDb, conversationId: string): void => {
  const prefix = `${conversationId}/`;
  db.run("DELETE FROM view_storage WHERE substr(view_id, 1, ?) = ?", prefix.length, prefix);
  db.run("DELETE FROM view_storage_views WHERE substr(view_id, 1, ?) = ?", prefix.length, prefix);
};

export const viewStorageDomain = {
  name: "viewStorage",
  migrations: [VIEW_STORAGE_MIGRATION],
  calls: {
    "viewStorage.write": {
      scope: "owner",
      maxBodyBytes: VIEW_STORAGE_LIMITS.maxViewBytes * 3,
      parse: parseWrite as (value: unknown) => ViewStorageWrite,
      handler: (ctx, args) => writeViewStorage(ctx, args),
    },
    "viewStorage.saved": {
      scope: "owner",
      maxBodyBytes: VIEW_STORAGE_LIMITS.maxViewBytes * 3,
      parse: parseViewSavedArgs,
      handler: (ctx, args) => savedViewValues(ctx, args),
    },
  },
  views: {
    "viewStorage.get": {
      parse: object({ viewId }),
      read: (ctx, args) => readViewStorage(ctx.db, args.viewId, ctx.ownerId),
    },
  },
  purge: (ctx) => {
    ctx.db.run("DELETE FROM view_storage");
    ctx.db.run("DELETE FROM view_storage_views");
    return { pending: false };
  },
} satisfies CoreDomain;
