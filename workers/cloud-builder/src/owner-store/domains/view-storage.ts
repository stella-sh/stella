import type { ViewStorageWrite } from "@stella/contracts/backend/view-storage";
import {
  viewStorageDomain as baseViewStorageDomain,
  deleteConversationViewStorage,
  VIEW_STORAGE_MIGRATION,
} from "@stella/owner-store/domains/view-storage";
import type { OwnerContext, OwnerDomain } from "../registry.js";
import { withWriteScope } from "../store.js";

export { deleteConversationViewStorage, VIEW_STORAGE_MIGRATION };

const baseWrite = baseViewStorageDomain.calls["viewStorage.write"];
const baseGet = baseViewStorageDomain.views["viewStorage.get"];

export const viewStorageDomain = {
  ...baseViewStorageDomain,
  purge: undefined,
  calls: {
    ...baseViewStorageDomain.calls,
    "viewStorage.write": {
      ...baseWrite,
      handler: (ctx: OwnerContext, args: ViewStorageWrite) =>
        withWriteScope(
          ctx.db,
          [
            { table: "view_storage", keys: [`view:${args.viewId}`] },
            { table: "view_storage_views", keys: [`view:${args.viewId}`] },
          ],
          () => baseWrite.handler(ctx, args),
        ),
    },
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
        return baseGet.read(ctx, args);
      },
      tables: ["view_storage", "view_storage_views", "content_storage", "conversations"],
      scopes: (args) => [
        { table: "view_storage", key: `view:${args.viewId}` },
        { table: "view_storage_views", key: `view:${args.viewId}` },
        { table: "conversations", key: "meta" },
      ],
    },
  },
} satisfies OwnerDomain;
