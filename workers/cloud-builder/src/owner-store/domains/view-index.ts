import { endItem } from "../content-edit.js";
import { retireStorage } from "../content-retirement.js";
import {
  viewIndexId,
  type RemovedViewResult,
  type ViewIndexClaimHelpersArgs,
  type ViewIndexRemoveViewArgs,
  type ViewIndexRecordArgs,
  type ViewIndexSetDataArgs,
  type ViewKind,
} from "@stella/contracts/backend/view-index";
import { assertOwnViewPath as assertPath, createViewIndex } from "@stella/owner-store/domains/view-index";
import type { OwnerContext, OwnerDbReader, OwnerDomain } from "../registry.js";
import { withScopedDb, withWriteScope } from "../store.js";
import { noteAppLeft, noteAppMade } from "./always-on.js";
import { refreshViewShare } from "./shares.js";

export {
  boundedViewTime,
  deleteConversationViewIndex,
  readIndexedView,
  setViewKind,
  VIEW_INDEX_DATA_AT_MIGRATION,
  VIEW_INDEX_HELPERS_MIGRATION,
  VIEW_INDEX_KIND_MIGRATION,
  VIEW_INDEX_MIGRATION,
  VIEW_INDEX_TRASH_MIGRATION,
  type RecordedVersion,
} from "@stella/owner-store/domains/view-index";

const namesReady = (db: OwnerDbReader) =>
  !!db.one("SELECT 1 FROM sqlite_master WHERE name='view_names'") &&
  !db.one("SELECT 1 FROM content_scan WHERE kind='view'");

export const assertOwnViewPath = (db: OwnerDbReader, conversationId: string, slug: string, filePath: string) =>
  assertPath(db, conversationId, slug, filePath, namesReady(db));

const viewIndex = createViewIndex<OwnerContext>({ changed: refreshViewShare, namesReady });

const scopedContext = (ctx: OwnerContext, keys: readonly string[]): OwnerContext => ({
  ...ctx,
  db: withScopedDb(ctx.db, [{ table: "view_index", keys }]),
});

export const recordViewVersion: typeof viewIndex.recordViewVersion = async (ctx, args) => {
  const id = viewIndexId(args.conversationId, args.slug);
  const recorded = await viewIndex.recordViewVersion(scopedContext(ctx, ["list", "trash", `view:${id}`]), args);
  noteAppMade(ctx, id);
  return recorded;
};

export const setViewData: typeof viewIndex.setViewData = (ctx, args) =>
  viewIndex.setViewData(
    scopedContext(ctx, [`view:${viewIndexId(args.conversationId, args.slug)}`]),
    args,
  );

const baseDomain = viewIndex.domain;
const baseRecord = baseDomain.calls["viewIndex.record"];
const baseRemove = baseDomain.calls["viewIndex.remove"];
const baseSetKind = baseDomain.calls["viewIndex.setKind"];
const baseSetData = baseDomain.calls["viewIndex.setData"];
const baseClaimHelpers = baseDomain.calls["viewIndex.claimHelpers"];
const baseRemoveView = baseDomain.calls["viewIndex.removeView"];
const baseRestore = baseDomain.calls["viewIndex.restore"];
const baseDeleteForever = baseDomain.calls["viewIndex.deleteForever"];
const baseTrashView = baseDomain.views["viewIndex.trash"];
const baseInternalRemoveView = baseDomain.internal["viewIndex.removeView"];

/** Every write that moves views in or out of Recently deleted: the lists, the views themselves and their helper claims. */
const trashScopes = (ids: readonly string[]) => [
  { table: "view_index", keys: ["list", "trash", ...ids.map((id) => `view:${id}`)] },
  { table: "view_helpers", keys: ["list", ...ids.map((id) => `view:${id}`)] },
];

/** The view a removal by slug will take (this chat's, else the account's only one by that slug), for its write scope. */
const removalTarget = (ctx: OwnerContext, args: ViewIndexRemoveViewArgs): string[] => {
  const own = viewIndexId(args.conversationId, args.slug);
  const bySlug = namesReady(ctx.db) ? "id IN (SELECT conversation_id || '/' || slug FROM view_names WHERE slug=?)" : "slug=?";
  const others = ctx.db.all<{ id: string }>(`SELECT id FROM view_index WHERE ${bySlug} AND removed_at IS NULL LIMIT 6`, args.slug).map((row) => row.id);
  return [...new Set([own, ...others])];
};

const removeViewHere = (ctx: OwnerContext, args: ViewIndexRemoveViewArgs, run: () => RemovedViewResult): RemovedViewResult => {
  const result = withWriteScope(ctx.db, trashScopes(removalTarget(ctx, args)), run);
  if (result.removed) noteAppLeft(ctx, result.id);
  return result;
};
const baseListView = baseDomain.views["viewIndex.list"];
const baseGetView = baseDomain.views["viewIndex.get"];
const baseDataView = baseDomain.views["viewIndex.data"];
const baseInternalRecord = baseDomain.internal["viewIndex.record"];
const baseInternalSetData = baseDomain.internal["viewIndex.setData"];
const baseInternalSetKind = baseDomain.internal["viewIndex.setKind"];

const idFromRecordArgs = (args: unknown): string | null => {
  const a = args as { conversationId?: unknown; slug?: unknown } | null;
  return typeof a?.conversationId === "string" && typeof a?.slug === "string"
    ? viewIndexId(a.conversationId, a.slug)
    : null;
};

export const viewIndexDomain = {
  ...baseDomain,
  purge: undefined,
  calls: {
    ...baseDomain.calls,
    "viewIndex.record": {
      ...baseRecord,
      handler: async (ctx: OwnerContext, args: ViewIndexRecordArgs) => {
        const id = viewIndexId(args.conversationId, args.slug);
        const recorded = await baseRecord.handler(scopedContext(ctx, ["list", "trash", `view:${id}`]), args);
        noteAppMade(ctx, id);
        return recorded;
      },
    },
    "viewIndex.remove": {
      ...baseRemove,
      handler: (ctx: OwnerContext, args: { id: string }) => {
        noteAppLeft(ctx, args.id);
        return withWriteScope(ctx.db, [{ table: "view_index", keys: ["list", "trash", `view:${args.id}`] }], () =>
          baseRemove.handler(ctx, args),
        );
      },
    },
    "viewIndex.removeView": {
      ...baseRemoveView,
      handler: (ctx: OwnerContext, args: ViewIndexRemoveViewArgs) => removeViewHere(ctx, args, () => baseRemoveView.handler(ctx, args)),
    },
    "viewIndex.restore": {
      ...baseRestore,
      handler: (ctx: OwnerContext, args: { ids: string[] }) => withWriteScope(ctx.db, trashScopes(args.ids), () => baseRestore.handler(ctx, args)),
    },
    "viewIndex.deleteForever": {
      ...baseDeleteForever,
      handler: async (ctx: OwnerContext, args: { ids?: string[]; all?: true }) => {
        if (!args.all && !args.ids?.length) return baseDeleteForever.handler(ctx, args);
        const deleted: string[] = [];
        const requested = [...new Set(args.ids)];
        const batch = 16;
        for (;;) {
          const ids = args.all
            ? ctx.db.all<{ id: string }>(
                "SELECT id FROM view_index WHERE removed_at<=? ORDER BY removed_at DESC LIMIT ?", ctx.now, batch,
              ).map(({ id }) => id)
            : requested.splice(0, batch);
          if (!ids.length) break;
          const result = ctx.storage.transactionSync(() => {
            const selected = withWriteScope(ctx.db, trashScopes(ids), () => baseDeleteForever.handler(ctx, { ids }));
            retireStorage(ctx, selected.deleted);
            for (const id of selected.deleted) endItem(ctx.db, "view", id);
            return selected;
          });
          deleted.push(...result.deleted);
          if (args.all ? ids.length < batch : !requested.length) break;
          await scheduler.wait(0);
        }
        return { deleted };
      },
    },
    "viewIndex.setKind": {
      ...baseSetKind,
      handler: (ctx: OwnerContext, args: { id: string; kind: ViewKind }) => {
        if (args.kind === "view") noteAppLeft(ctx, args.id);
        const changed = withWriteScope(ctx.db, [{ table: "view_index", keys: ["list", "trash", `view:${args.id}`] }], () =>
          baseSetKind.handler(ctx, args),
        );
        if (args.kind === "app") noteAppMade(ctx, args.id, true);
        return changed;
      },
    },
    "viewIndex.setData": {
      ...baseSetData,
      handler: (ctx: OwnerContext, args: ViewIndexSetDataArgs) =>
        baseSetData.handler(scopedContext(ctx, [`view:${viewIndexId(args.conversationId, args.slug)}`]), args),
    },
    "viewIndex.claimHelpers": {
      ...baseClaimHelpers,
      handler: (ctx: OwnerContext, args: ViewIndexClaimHelpersArgs) => {
        const had = ctx.db.all<{ id: string }>("SELECT id FROM view_helpers WHERE device_id = ?", args.deviceId).map((row) => row.id);
        const keys = ["list", ...new Set([...had, ...args.ids])].map((id) => (id === "list" ? id : `view:${id}`));
        return withWriteScope(ctx.db, [{ table: "view_helpers", keys }], () => baseClaimHelpers.handler(ctx, args));
      },
    },
  },
  internal: {
    ...baseDomain.internal,
    "viewIndex.record": async (ctx, args) => {
      const id = idFromRecordArgs(args);
      const recorded = await baseInternalRecord(id ? scopedContext(ctx, ["list", "trash", `view:${id}`]) : ctx, args);
      if (id) noteAppMade(ctx, id);
      return recorded;
    },
    "viewIndex.removeView": (ctx, args) => {
      const a = args as Partial<ViewIndexRemoveViewArgs> | null;
      if (typeof a?.conversationId !== "string" || typeof a?.slug !== "string") return baseInternalRemoveView(ctx, args);
      return removeViewHere(ctx, a as ViewIndexRemoveViewArgs, () => baseInternalRemoveView(ctx, args) as RemovedViewResult);
    },
    "viewIndex.setData": (ctx, args) => {
      const id = idFromRecordArgs(args);
      return baseInternalSetData(id ? scopedContext(ctx, [`view:${id}`]) : ctx, args);
    },
    "viewIndex.setKind": (ctx, args) => {
      const id = typeof (args as { id?: unknown } | null)?.id === "string" ? (args as { id: string }).id : null;
      if (!id) return baseInternalSetKind(ctx, args);
      const kind = (args as { kind?: unknown }).kind;
      if (kind === "view") noteAppLeft(ctx, id);
      const changed = withWriteScope(ctx.db, [{ table: "view_index", keys: ["list", "trash", `view:${id}`] }], () =>
        baseInternalSetKind(ctx, args),
      );
      if (kind === "app") noteAppMade(ctx, id, true);
      return changed;
    },
  },
  views: {
    ...baseDomain.views,
    "viewIndex.list": {
      ...baseListView,
      key: "id",
      tables: ["view_index", "view_helpers", "conversations"],
      scopes: () => [
        { table: "view_index", key: "list" },
        { table: "view_helpers", key: "list" },
        { table: "conversations", key: "meta" },
      ],
    },
    "viewIndex.get": {
      ...baseGetView,
      tables: ["view_index", "view_helpers", "conversations"],
      scopes: (args) => [
        { table: "view_index", key: `view:${args.id}` },
        { table: "view_helpers", key: `view:${args.id}` },
        { table: "conversations", key: "meta" },
      ],
    },
    "viewIndex.trash": {
      ...baseTrashView,
      key: "id",
      tables: ["view_index", "view_helpers", "conversations"],
      scopes: () => [
        { table: "view_index", key: "trash" },
        { table: "view_helpers", key: "list" },
        { table: "conversations", key: "meta" },
      ],
    },
    "viewIndex.data": {
      ...baseDataView,
      tables: ["view_index", "conversations"],
      scopes: (args) => [
        { table: "view_index", key: `view:${args.id}` },
        { table: "conversations", key: "meta" },
      ],
    },
  },
} satisfies OwnerDomain;
