// The account's Stella Views, for the Apps and Views lists (`@stella/contracts/backend/view-index`):
// one row per view (`<conversationId>/<slug>`) with its newest version and which list it is in. Every way a version lands records
// here: the orchestrator's `view` tool on a computer (`viewIndex.record`), the cloud orchestrator's
// (`cloud-view-tool.ts`, internal) and a task's view card (`conversations.publishView`). A version
// older than the row's newest is ignored, so versions arriving out of order settle on the newest.
// A shared view's link follows each new version (the cloud's `changed` hook, `refreshViewShare`).
// The same domain runs in the account's cloud store and in a computer's own store (no account).
//
// Live data: `data_json` is the view's newest data and `data_at` when it was written. A version's own
// data lands there at the version's time, and `viewIndex.setData` replaces it alone (no new version),
// so Stella, a task, a scheduled task or a watch updates what `useData()` shows on every device
// (devices watch `viewIndex.data`). Older data than the newest is ignored, as older versions are.
//
// Kind: `kind` is the list the view is in (null = a view, as every row from before kinds is), and
// `agent_kind` what Stella last made it as. The user moves a view with `viewIndex.setKind`, which
// writes `kind` alone; a version changes `kind` only when Stella gives a different kind than her
// last, so an edit that repeats the kind out of habit never undoes the user's choice.
import {
  indexedViewKind,
  VIEW_INDEX_ID_PATTERN,
  VIEW_INDEX_LIMITS,
  viewIndexId,
  viewSourceIcon,
  type IndexedView,
  type IndexedViewSource,
  type ViewIndexClaimHelpersArgs,
  type ViewIndexRecordArgs,
  type ViewIndexSetDataArgs,
  type ViewIndexSetDataResult,
  type ViewKind,
  type ViewLiveData,
} from "@stella/contracts/backend/view-index";
import { VIEW_CLOCK_SKEW_MS } from "@stella/views/conversation";
import { viewIdentityFromPath } from "@stella/views/paths";
import { array, empty, json, literal, number, object, optional, string } from "../args.js";
import type { CoreDomain, OwnerCoreContext, OwnerDb, OwnerDbReader } from "../core.js";
import { RpcError } from "../errors.js";
import { enforceOwnerRateLimit } from "../rate-limit.js";

export const VIEW_INDEX_MIGRATION = {
  id: "viewIndex.1-init",
  statements: [
    `CREATE TABLE view_index (
       id TEXT PRIMARY KEY,
       conversation_id TEXT NOT NULL,
       slug TEXT NOT NULL,
       file_path TEXT NOT NULL,
       title TEXT NOT NULL,
       icon TEXT,
       source TEXT NOT NULL,
       data_json TEXT,
       version INTEGER NOT NULL,
       created_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL,
       removed_at INTEGER
     )`,
    "CREATE INDEX view_index_recent ON view_index (updated_at DESC)",
    "CREATE INDEX view_index_by_conversation ON view_index (conversation_id)",
  ],
};

export const VIEW_INDEX_KIND_MIGRATION = {
  id: "viewIndex.2-kind",
  statements: [
    "ALTER TABLE view_index ADD COLUMN kind TEXT",
    "ALTER TABLE view_index ADD COLUMN agent_kind TEXT",
  ],
};

export const VIEW_INDEX_DATA_AT_MIGRATION = {
  id: "viewIndex.3-data-at",
  statements: ["ALTER TABLE view_index ADD COLUMN data_at INTEGER"],
};

/** Versions a burst of edits can produce, with room. */
/** Which computer runs each App's helper (`viewIndex.claimHelpers`), kept apart from the versions so a claim can come before the App's first version does. */
export const VIEW_INDEX_HELPERS_MIGRATION = {
  id: "viewIndex.4-helpers",
  statements: [
    `CREATE TABLE view_helpers (
       id TEXT PRIMARY KEY,
       device_id TEXT NOT NULL,
       claimed_at INTEGER NOT NULL
     )`,
    "CREATE INDEX view_helpers_by_device ON view_helpers (device_id)",
  ],
};

const RECORD_RATE = { count: 240, windowMs: 60_000 };
const CLAIM_RATE = { count: 60, windowMs: 60_000 };
const DEVICE_ID_PATTERN = /^[A-Za-z0-9._~-]{1,256}$/u;
const SLUG_PATTERN = /^[\w.-]{1,128}$/u;
const CONVERSATION_PATTERN = /^[\w.:-]{1,160}$/u;

type ListRow = {
  id: string;
  conversation_id: string;
  slug: string;
  file_path: string;
  title: string;
  icon: string | null;
  version: number;
  created_at: number;
  updated_at: number;
  kind: string | null;
  conversation_title: string | null;
  helper_device_id: string | null;
};

type SourceRow = ListRow & { source: string; data_json: string | null };

const encoder = new TextEncoder();

const toView = (row: ListRow): IndexedView => ({
  id: row.id,
  kind: indexedViewKind(row),
  conversationId: row.conversation_id,
  slug: row.slug,
  filePath: row.file_path,
  title: row.title,
  icon: row.icon,
  version: row.version,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  conversationTitle: row.conversation_title?.trim() || null,
  helperDeviceId: row.helper_device_id ?? null,
});

const META = `v.id, v.kind, v.conversation_id, v.slug, v.file_path, v.title, v.icon, v.version, v.created_at, v.updated_at, c.title AS conversation_title, h.device_id AS helper_device_id`;
// A view whose chat was deleted leaves the list with it (the purge removes its row later).
const VISIBLE = `FROM view_index v LEFT JOIN conversations c ON c.conversation_id = v.conversation_id LEFT JOIN view_helpers h ON h.id = v.id
  WHERE v.removed_at IS NULL AND (c.conversation_id IS NULL OR c.deleted_at IS NULL)`;

const listViews = (db: OwnerDbReader): IndexedView[] =>
  db.all<ListRow>(`SELECT ${META} ${VISIBLE} ORDER BY v.updated_at DESC LIMIT ?`, VIEW_INDEX_LIMITS.maxListed).map(toView);

/** One view with its newest source and data, or null when the account has no such view. */
export const readIndexedView = (db: OwnerDbReader, id: string): IndexedViewSource | null => {
  const row = db.one<SourceRow>(`SELECT ${META}, v.source, v.data_json ${VISIBLE} AND v.id = ?`, id);
  if (!row) return null;
  let data: unknown;
  let hasData = false;
  if (row.data_json !== null) {
    try {
      data = JSON.parse(row.data_json);
      hasData = true;
    } catch {
      hasData = false;
    }
  }
  return { ...toView(row), source: row.source, ...(hasData ? { data } : {}) };
};

export type RecordedVersion = { recorded: boolean; version: number };


/** A version's time from a device, bounded by the server's clock, so no version can claim to be newer than everything after it. */
export const boundedViewTime = (createdAt: number, now: number): number => Math.max(0, Math.min(createdAt, now + VIEW_CLOCK_SKEW_MS));

const FLAT_VIEW_RE = /(?:^|[\\/])outputs[\\/]views[\\/]([\w.-]{1,128})\.view\.(?:tsx|ts|jsx|js)$/iu;

/**
 * A view's path names the view it is (devices take its storage and file from it), so it must be
 * this conversation's: `…/outputs/views/<this conversation>/<slug>.view.tsx`, or, for a view from
 * before chats had folders, `…/outputs/views/<slug>.view.tsx` that no other conversation's view has.
 */
export const assertOwnViewPath = (db: OwnerDbReader, conversationId: string, slug: string, filePath: string): void => {
  const refuse = () => {
    throw new RpcError("FORBIDDEN", "That path belongs to another view.");
  };
  if (/(?:^|[\\/])\.\.?(?:[\\/]|$)/u.test(filePath)) refuse();
  const named = viewIdentityFromPath(filePath);
  if (named) {
    if (named.conversationId !== conversationId || named.slug !== slug) refuse();
  } else if (FLAT_VIEW_RE.exec(filePath)?.[1] !== slug) {
    refuse();
  }
  const other = db.one<{ conversation_id: string }>("SELECT conversation_id FROM view_index WHERE file_path = ? AND conversation_id != ? LIMIT 1", filePath, conversationId);
  if (other) refuse();
};

/**
 * Records one version of a view. Newer than the row's newest (or the first): it becomes the view's
 * version and the view returns to its list if it was taken off. Older: nothing changes. A kind
 * different from the one Stella gave last moves the view to that list, even with the same source.
 */
const recordVersion = async <C extends OwnerCoreContext>(ctx: C, args: ViewIndexRecordArgs, hooks: ViewIndexHooks<C>): Promise<RecordedVersion> => {
  const id = viewIndexId(args.conversationId, args.slug);
  if (!VIEW_INDEX_ID_PATTERN.test(id)) throw new RpcError("BAD_REQUEST", "That isn't a view's name.");
  if (encoder.encode(args.source).byteLength > VIEW_INDEX_LIMITS.maxSourceBytes) {
    throw new RpcError("BAD_REQUEST", `A view's source is limited to ${VIEW_INDEX_LIMITS.maxSourceBytes / 1024} KB.`);
  }
  const title = args.title.trim().slice(0, VIEW_INDEX_LIMITS.maxTitleChars) || args.slug;
  // Data that doesn't fit stays with the version in the chat; opened from Apps, the view runs without it.
  const dataJson = args.data !== undefined ? indexableData(args.data) : null;
  assertOwnViewPath(ctx.db, args.conversationId, args.slug, args.filePath);
  const createdAt = boundedViewTime(args.createdAt, ctx.now);
  const existing = ctx.db.one<{ version: number; updated_at: number; source: string; data_json: string | null; data_at: number | null; title: string; removed_at: number | null; agent_kind: string | null }>(
    "SELECT version, updated_at, source, data_json, data_at, title, removed_at, agent_kind FROM view_index WHERE id = ?",
    id,
  );
  // Stella's kind counts only when it differs from the one she gave last (none given counts as a view).
  const newKind: ViewKind | null = existing && args.kind !== undefined && args.kind !== indexedViewKind({ kind: existing.agent_kind }) ? args.kind : null;
  if (newKind) ctx.db.run("UPDATE view_index SET kind = ?, agent_kind = ? WHERE id = ?", newKind, newKind, id);
  // A row stamped ahead of the server's clock (before times were bounded) holds no version back.
  if (existing && boundedViewTime(existing.updated_at, ctx.now) > createdAt) return { recorded: false, version: existing.version };
  if (
    existing &&
    existing.source === args.source &&
    existing.title === title &&
    (args.data === undefined || existing.data_json === dataJson) &&
    existing.removed_at === null
  ) {
    return { recorded: false, version: existing.version };
  }
  const icon = viewSourceIcon(args.source);
  if (existing) {
    // A version's data replaces the live data unless newer data landed after it (`setData`).
    const takesData = args.data !== undefined && createdAt >= (existing.data_at ?? 0) ? 1 : 0;
    ctx.db.run(
      `UPDATE view_index SET file_path = ?, title = ?, icon = ?, source = ?,
         data_json = CASE WHEN ? THEN ? ELSE data_json END,
         data_at = CASE WHEN ? THEN ? ELSE data_at END,
         version = version + 1, updated_at = ?, removed_at = NULL
       WHERE id = ?`,
      args.filePath,
      title,
      icon,
      args.source,
      takesData,
      dataJson,
      takesData,
      createdAt,
      createdAt,
      id,
    );
  } else {
    ctx.db.run(
      `INSERT INTO view_index
         (id, conversation_id, slug, file_path, title, icon, source, data_json, data_at, version, created_at, updated_at, kind, agent_kind)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
      id,
      args.conversationId,
      args.slug,
      args.filePath,
      title,
      icon,
      args.source,
      dataJson,
      args.data !== undefined ? createdAt : null,
      createdAt,
      createdAt,
      args.kind ?? null,
      args.kind ?? null,
    );
  }
  const version = (existing?.version ?? 0) + 1;
  await viewChanged(ctx, id, hooks);
  return { recorded: true, version };
};

const recordArgs = object({
  conversationId: string({ min: 1, max: 160, pattern: CONVERSATION_PATTERN }),
  filePath: string({ min: 1, max: VIEW_INDEX_LIMITS.maxFilePathChars }),
  slug: string({ min: 1, max: 128, pattern: SLUG_PATTERN }),
  title: string({ min: 1, max: VIEW_INDEX_LIMITS.maxTitleChars * 4 }),
  source: string({ min: 1, max: VIEW_INDEX_LIMITS.maxSourceBytes }),
  // Sized loosely: data too big for the index is dropped, not refused (see recordViewVersion).
  data: optional(json({ maxBytes: 4 * 1024 * 1024 })),
  createdAt: number({ min: 0 }),
  kind: optional(literal("view", "app")),
});

/** Data a version, or `setData`, may keep in the index; null when it doesn't fit. */
const indexableData = (data: unknown): string | null => {
  const text = JSON.stringify(data);
  return text !== undefined && encoder.encode(text).byteLength <= VIEW_INDEX_LIMITS.maxDataBytes ? text : null;
};

/**
 * Replaces a view's live data (no new version of its code): every device showing it swaps to it, and
 * a shared link carries it from then on. The view must already be the account's; data older than
 * what the view has is ignored.
 */
const setData = async <C extends OwnerCoreContext>(ctx: C, args: ViewIndexSetDataArgs, hooks: ViewIndexHooks<C>): Promise<ViewIndexSetDataResult> => {
  const id = viewIndexId(args.conversationId, args.slug);
  if (!VIEW_INDEX_ID_PATTERN.test(id)) throw new RpcError("BAD_REQUEST", "That isn't a view's name.");
  if (args.data === undefined) throw new RpcError("BAD_REQUEST", "data is required.");
  const dataJson = indexableData(args.data);
  if (dataJson === null) throw new RpcError("BAD_REQUEST", `A view's data is limited to ${VIEW_INDEX_LIMITS.maxDataBytes / 1024} KB of JSON.`);
  const row = ctx.db.one<{ file_path: string; title: string; data_json: string | null; data_at: number | null }>(
    `SELECT v.file_path, v.title, v.data_json, v.data_at FROM view_index v LEFT JOIN conversations c ON c.conversation_id = v.conversation_id
     WHERE v.id = ? AND (c.conversation_id IS NULL OR c.deleted_at IS NULL)`,
    id,
  );
  if (!row) throw new RpcError("NOT_FOUND", `This chat has no view with slug "${args.slug}".`);
  const at = boundedViewTime(args.createdAt, ctx.now);
  const result = { id, filePath: row.file_path, title: row.title };
  if ((row.data_at ?? 0) > at) return { updated: false, ...result, dataAt: row.data_at ?? 0 };
  if (row.data_json === dataJson && row.data_at !== null) return { updated: false, ...result, dataAt: row.data_at };
  ctx.db.run("UPDATE view_index SET data_json = ?, data_at = ? WHERE id = ?", dataJson, at, id);
  await viewChanged(ctx, id, hooks);
  return { updated: true, ...result, dataAt: at };
};

/** A view's live data, or null when it has none. Data from before `data_at` existed counts as older than anything. */
const readViewData = (db: OwnerDbReader, id: string): ViewLiveData | null => {
  const row = db.one<{ data_json: string | null; data_at: number | null }>(
    `SELECT v.data_json, v.data_at FROM view_index v LEFT JOIN conversations c ON c.conversation_id = v.conversation_id
     WHERE v.id = ? AND (c.conversation_id IS NULL OR c.deleted_at IS NULL)`,
    id,
  );
  if (!row || row.data_json === null) return null;
  try {
    return { data: JSON.parse(row.data_json) as unknown, dataAt: row.data_at ?? 0 };
  } catch {
    return null;
  }
};

const setDataArgs = object({
  conversationId: string({ min: 1, max: 160, pattern: CONVERSATION_PATTERN }),
  slug: string({ min: 1, max: 128, pattern: SLUG_PATTERN }),
  // Sized loosely here; setViewData refuses what the index can't keep, with the limit in the message.
  data: json({ maxBytes: 4 * 1024 * 1024 }),
  createdAt: number({ min: 0 }),
});

const SET_DATA_RATE = { count: VIEW_INDEX_LIMITS.setDataPerMinute, windowMs: 60_000 };

/** Moves a view to Apps or Views (the user's choice, or Stella's at their request); a view taken off its list comes back. */
export const setViewKind = (db: OwnerDb, id: string, kind: ViewKind): { kind: ViewKind } => {
  const row = db.one<{ id: string }>("SELECT id FROM view_index WHERE id = ?", id);
  if (!row) throw new RpcError("NOT_FOUND", "That view isn't in your account any more.");
  db.run("UPDATE view_index SET kind = ?, removed_at = NULL WHERE id = ?", kind, id);
  return { kind };
};

/** Forgets every view a deleted conversation made. */
export const deleteConversationViewIndex = (db: OwnerDb, conversationId: string): void => {
  db.run("DELETE FROM view_index WHERE conversation_id = ?", conversationId);
  db.run("DELETE FROM view_helpers WHERE substr(id, 1, length(?) + 1) = ? || '/'", conversationId, conversationId);
};

/** Makes `args.ids` the Apps whose helpers `args.deviceId` runs; returns the ids whose computer changed. */
export const claimViewHelpers = (db: OwnerDb, now: number, args: ViewIndexClaimHelpersArgs): { changed: string[] } => {
  const wanted = new Set(args.ids);
  const changed: string[] = [];
  for (const { id } of db.all<{ id: string }>("SELECT id FROM view_helpers WHERE device_id = ?", args.deviceId)) {
    if (wanted.has(id)) continue;
    db.run("DELETE FROM view_helpers WHERE id = ? AND device_id = ?", id, args.deviceId);
    changed.push(id);
  }
  for (const id of wanted) {
    if (db.one<{ device_id: string }>("SELECT device_id FROM view_helpers WHERE id = ?", id)?.device_id === args.deviceId) continue;
    db.run(
      "INSERT INTO view_helpers (id, device_id, claimed_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET device_id = excluded.device_id, claimed_at = excluded.claimed_at",
      id,
      args.deviceId,
      now,
    );
    changed.push(id);
  }
  return { changed };
};

const idArg = string({ min: 3, max: 300, pattern: VIEW_INDEX_ID_PATTERN });
const setKindArgs = object({ id: idArg, kind: literal("view", "app") });
const claimHelpersArgs = object({
  deviceId: string({ min: 1, max: 256, pattern: DEVICE_ID_PATTERN }),
  ids: array(idArg, { max: VIEW_INDEX_LIMITS.maxHelperApps }),
});

/** What the store does beyond the index when a view gets a new version or new data. */
export type ViewIndexHooks<C extends OwnerCoreContext> = {
  /** The cloud's: a shared view's link follows it. A failure leaves the version recorded. */
  changed?: (ctx: C, view: IndexedViewSource) => Promise<void>;
};

const viewChanged = async <C extends OwnerCoreContext>(ctx: C, id: string, hooks: ViewIndexHooks<C>): Promise<void> => {
  if (!hooks.changed) return;
  const view = readIndexedView(ctx.db, id);
  if (!view) return;
  try {
    await hooks.changed(ctx, view);
  } catch (error) {
    // The version is recorded; its link catches up on the next version or Share.
    console.error(JSON.stringify({ event: "view_share_refresh_failed", message: error instanceof Error ? error.message : String(error) }));
  }
};

/** The view index for one kind of store, with that store's hooks. */
export const createViewIndex = <C extends OwnerCoreContext>(hooks: ViewIndexHooks<C> = {}) => {
  const recordViewVersion = (ctx: C, args: ViewIndexRecordArgs) => recordVersion(ctx, args, hooks);
  const setViewData = (ctx: C, args: ViewIndexSetDataArgs) => setData(ctx, args, hooks);
  const setDataLimited = async (ctx: C, args: ViewIndexSetDataArgs): Promise<ViewIndexSetDataResult> => {
    enforceOwnerRateLimit(ctx.db, ctx.now, "viewIndex.setData", SET_DATA_RATE, "Views' data was updated too often. Please wait a moment.");
    return await setViewData(ctx, args);
  };
  const record = async (ctx: C, args: ViewIndexRecordArgs): Promise<RecordedVersion> => {
    enforceOwnerRateLimit(ctx.db, ctx.now, "viewIndex.record", RECORD_RATE, "Too many view versions. Please wait a moment.");
    return await recordViewVersion(ctx, args);
  };
  const claimHelpers = (ctx: C, args: ViewIndexClaimHelpersArgs): { changed: string[] } => {
    enforceOwnerRateLimit(ctx.db, ctx.now, "viewIndex.claimHelpers", CLAIM_RATE, "Too many App helper updates. Please wait a moment.");
    return claimViewHelpers(ctx.db, ctx.now, args);
  };
  const remove = (ctx: C, args: { id: string }): { removed: true } => {
    ctx.db.run("UPDATE view_index SET removed_at = ? WHERE id = ? AND removed_at IS NULL", ctx.now, args.id);
    return { removed: true };
  };
  const domain = {
    name: "viewIndex",
    migrations: [VIEW_INDEX_MIGRATION, VIEW_INDEX_KIND_MIGRATION, VIEW_INDEX_DATA_AT_MIGRATION, VIEW_INDEX_HELPERS_MIGRATION],
    calls: {
      "viewIndex.record": {
        scope: "owner",
        maxBodyBytes: VIEW_INDEX_LIMITS.maxSourceBytes * 2 + 4 * 1024 * 1024 + 16 * 1024,
        parse: recordArgs as (value: unknown) => ViewIndexRecordArgs,
        handler: record,
      },
      "viewIndex.remove": {
        scope: "owner",
        parse: object({ id: idArg }),
        handler: remove,
      },
      "viewIndex.setKind": {
        scope: "owner",
        parse: setKindArgs,
        handler: (ctx: C, args: { id: string; kind: ViewKind }) => setViewKind(ctx.db, args.id, args.kind),
      },
      "viewIndex.setData": {
        scope: "owner",
        maxBodyBytes: 4 * 1024 * 1024 + 16 * 1024,
        parse: setDataArgs as (value: unknown) => ViewIndexSetDataArgs,
        handler: setDataLimited,
      },
      "viewIndex.claimHelpers": {
        scope: "owner",
        maxBodyBytes: 64 * 1024,
        parse: claimHelpersArgs as (value: unknown) => ViewIndexClaimHelpersArgs,
        handler: claimHelpers,
      },
    },
    views: {
      "viewIndex.list": {
        parse: empty(),
        read: (ctx) => listViews(ctx.db),
      },
      "viewIndex.get": {
        parse: object({ id: idArg }),
        read: (ctx, args) => readIndexedView(ctx.db, args.id),
      },
      "viewIndex.data": {
        parse: object({ id: idArg }),
        read: (ctx, args) => readViewData(ctx.db, args.id),
      },
    },
    internal: {
      // The cloud orchestrator's `view` tool (cloud-view-tool.ts).
      "viewIndex.record": (ctx: C, args: unknown) => recordViewVersion(ctx, recordArgs(args) as ViewIndexRecordArgs),
      // The cloud orchestrator's `view` tool showing a view by its slug (a task's, or one of its own).
      "viewIndex.get": (ctx: C, args: unknown) => readIndexedView(ctx.db, object({ id: idArg })(args).id),
      // The cloud orchestrator's `view` tool, and a cloud task's (turn broker), updating a view's data alone.
      "viewIndex.setData": (ctx: C, args: unknown) => setDataLimited(ctx, setDataArgs(args) as ViewIndexSetDataArgs),
      // The cloud orchestrator's `view` tool moving a view by its slug, at the user's request.
      "viewIndex.setKind": (ctx: C, args: unknown) => {
        const parsed = setKindArgs(args);
        return setViewKind(ctx.db, parsed.id, parsed.kind);
      },
    },
    purge: (ctx: C) => {
      ctx.db.run("DELETE FROM view_index");
      ctx.db.run("DELETE FROM view_helpers");
      return { pending: false };
    },
  } satisfies CoreDomain<C>;
  return { domain, recordViewVersion, setViewData };
};
