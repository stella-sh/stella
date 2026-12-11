// Views' saved storage runs the same in the account's cloud store and a computer's own store.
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
      tables: ["view_storage", "view_storage_views"],
      scopes: (args) => [
        { table: "view_storage", key: `view:${args.viewId}` },
        { table: "view_storage_views", key: `view:${args.viewId}` },
      ],
    },
  },
} satisfies OwnerDomain;
