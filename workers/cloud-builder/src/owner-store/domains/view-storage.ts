import type { ViewSavedArgs, ViewStorageWrite } from "@stella/contracts/backend/view-storage";
import {
  viewStorageDomain as baseViewStorageDomain,
  deleteConversationViewStorage,
  parseViewSavedArgs,
  savedViewValues,
  VIEW_STORAGE_MIGRATION,
} from "@stella/owner-store/domains/view-storage";
import { findViewBySlug } from "@stella/owner-store/domains/view-index";
import { noteOwnerWrite, viewGuests } from "./together.js";
import type { OwnerContext, OwnerDomain } from "../registry.js";
import { withWriteScope } from "../store.js";

export { deleteConversationViewStorage, VIEW_STORAGE_MIGRATION };

const baseWrite = baseViewStorageDomain.calls["viewStorage.write"];
const baseGet = baseViewStorageDomain.views["viewStorage.get"];

const storageScopes = (viewId: string) => [
  { table: "view_storage", keys: [`view:${viewId}`] },
  { table: "view_storage_views", keys: [`view:${viewId}`] },
];

const saved = (ctx: OwnerContext, args: ViewSavedArgs) => {
  const { id } = findViewBySlug(ctx.db, args);
  const result = withWriteScope(ctx.db, storageScopes(id), () => savedViewValues(ctx, args));
  if (args.changes?.length) noteOwnerWrite(ctx, id);
  return { ...result, ...viewGuests(ctx.db, id, ctx.now) };
};

export const viewStorageDomain = {
  ...baseViewStorageDomain,
  calls: {
    ...baseViewStorageDomain.calls,
    "viewStorage.write": {
      ...baseWrite,
      handler: (ctx: OwnerContext, args: ViewStorageWrite) => {
        const written = withWriteScope(ctx.db, storageScopes(args.viewId), () => baseWrite.handler(ctx, args));
        noteOwnerWrite(ctx, args.viewId);
        return written;
      },
    },
    "viewStorage.saved": { ...baseViewStorageDomain.calls["viewStorage.saved"], handler: saved },
  },
  internal: {
    "viewStorage.saved": (ctx: OwnerContext, args: unknown) => saved(ctx, parseViewSavedArgs(args)),
  },
  views: {
    ...baseViewStorageDomain.views,
    "viewStorage.get": {
      ...baseGet,
      read: (ctx, args) => {
        const id = args.viewId.split("/")[0]!;
        if (ctx.db.one("SELECT 1 FROM conversations WHERE conversation_id=? AND deleted_at IS NOT NULL", id)) {
          return { viewId: args.viewId, seq: 0, values: {}, owner: ctx.ownerId };
        }
        return { ...baseGet.read(ctx, args), ...viewGuests(ctx.db, args.viewId, ctx.now) };
      },
      tables: ["view_storage", "view_storage_views", "conversations", "together_links"],
      scopes: (args) => [
        { table: "view_storage", key: `view:${args.viewId}` },
        { table: "view_storage_views", key: `view:${args.viewId}` },
        { table: "conversations", key: "meta" },
        { table: "together_links", key: "*" },
      ],
    },
  },
} satisfies OwnerDomain;
