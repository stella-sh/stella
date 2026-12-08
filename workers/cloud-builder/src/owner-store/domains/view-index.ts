// The account's view index (`@stella/owner-store/domains/view-index`, shared with a computer's own
// store): in the cloud, a shared view's link follows each new version and each new data.
import {
  viewIndexId,
  type ViewIndexClaimHelpersArgs,
  type ViewIndexRecordArgs,
  type ViewIndexSetDataArgs,
  type ViewKind,
} from "@stella/contracts/backend/view-index";
import { createViewIndex } from "@stella/owner-store/domains/view-index";
import type { OwnerContext, OwnerDomain } from "../registry.js";
import { withScopedDb, withWriteScope } from "../store.js";
import { refreshViewShare } from "./shares.js";

export {
  assertOwnViewPath,
  boundedViewTime,
  deleteConversationViewIndex,
  readIndexedView,
  setViewKind,
  VIEW_INDEX_DATA_AT_MIGRATION,
  VIEW_INDEX_HELPERS_MIGRATION,
  VIEW_INDEX_KIND_MIGRATION,
  VIEW_INDEX_MIGRATION,
  type RecordedVersion,
} from "@stella/owner-store/domains/view-index";

const viewIndex = createViewIndex<OwnerContext>({ changed: refreshViewShare });

const scopedContext = (ctx: OwnerContext, keys: readonly string[]): OwnerContext => ({
  ...ctx,
  db: withScopedDb(ctx.db, [{ table: "view_index", keys }]),
});

export const recordViewVersion: typeof viewIndex.recordViewVersion = (ctx, args) =>
  viewIndex.recordViewVersion(
    scopedContext(ctx, ["list", `view:${viewIndexId(args.conversationId, args.slug)}`]),
    args,
  );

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
  calls: {
    ...baseDomain.calls,
    "viewIndex.record": {
      ...baseRecord,
      handler: (ctx: OwnerContext, args: ViewIndexRecordArgs) =>
        baseRecord.handler(scopedContext(ctx, ["list", `view:${viewIndexId(args.conversationId, args.slug)}`]), args),
    },
    "viewIndex.remove": {
      ...baseRemove,
      handler: (ctx: OwnerContext, args: { id: string }) =>
        withWriteScope(ctx.db, [{ table: "view_index", keys: ["list", `view:${args.id}`] }], () =>
          baseRemove.handler(ctx, args),
        ),
    },
    "viewIndex.setKind": {
      ...baseSetKind,
      handler: (ctx: OwnerContext, args: { id: string; kind: ViewKind }) =>
        withWriteScope(ctx.db, [{ table: "view_index", keys: ["list", `view:${args.id}`] }], () =>
          baseSetKind.handler(ctx, args),
        ),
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
    "viewIndex.record": (ctx, args) => {
      const id = idFromRecordArgs(args);
      return baseInternalRecord(id ? scopedContext(ctx, ["list", `view:${id}`]) : ctx, args);
    },
    "viewIndex.setData": (ctx, args) => {
      const id = idFromRecordArgs(args);
      return baseInternalSetData(id ? scopedContext(ctx, [`view:${id}`]) : ctx, args);
    },
    "viewIndex.setKind": (ctx, args) => {
      const id = typeof (args as { id?: unknown } | null)?.id === "string" ? (args as { id: string }).id : null;
      return id
        ? withWriteScope(ctx.db, [{ table: "view_index", keys: ["list", `view:${id}`] }], () =>
            baseInternalSetKind(ctx, args),
          )
        : baseInternalSetKind(ctx, args);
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
