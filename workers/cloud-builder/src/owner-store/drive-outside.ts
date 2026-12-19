import type { DriveFileUrl } from "@stella/contracts/backend/drive";
import type { RpcResponse } from "@stella/contracts/backend/protocol";
import type { PagePreviewShape } from "@stella/contracts/page-preview";
import type { BillingPlan } from "@stella/contracts/billing-plans";
import type { RenderedPagePreview } from "../drive-page-preview.js";
import type { LinkedFile } from "../linked-file-row.js";
import { unwrapRpc } from "./errors.js";

/**
 * Everything a Drive handler needs that isn't in Drive's own tables or its bucket: signed addresses, pictures made from
 * files, plans, other parts of the account. The handlers also run where a moved Drive lives, in a Worker that must stay
 * small to wake quickly and holds no secret, so they import none of it. The account passes it in. See drive-host.ts.
 */
export type DriveSigner = {
  presign(args: { method: "GET" | "PUT"; key: string; expiresInSeconds: number; now?: number; contentDisposition?: string }): Promise<string>;
  /** "changed": the source is no longer the version asked for. */
  copy(args: { from: string; to: string; ifSourceEtagMatches?: string; contentType?: string }): Promise<"copied" | "changed">;
};
export type ChatImage = { r2Key: string; contentType: string; sizeBytes: number; assumeMissing?: boolean };
export type DriveOutside = {
  /** Null: this deployment can't sign addresses. */
  signer: DriveSigner | null;
  /** The largest file this deployment can take, when it is smaller than any plan's. */
  maxPutBytes: number | null;
  /** Makes the copy of an image that models see. False: it isn't a usable image. */
  prepareImage(image: ChatImage): Promise<boolean>;
  /** The same, without waiting. It may fail: the chat makes its own when it needs one. */
  prepareImageSoon(image: ChatImage): void;
  renderPage(r2Key: string, shape: PagePreviewShape): Promise<RenderedPagePreview>;
  liveFileUrl(file: LinkedFile): Promise<DriveFileUrl>;
  allowLinkedFileCopies(): Promise<boolean>;
  plan(): { plan: BillingPlan; unlimited: boolean };
  /** Only for a Drive in the account's own database. A moved one leaves notices: see `drive.endShares`. */
  endShares(targets: readonly { path: string; folder: boolean }[]): Promise<void>;
};

/** The account's side of {@link DriveOutside} for a Drive in another object: lives for one call. Every answer is plain data. */
export type DriveHostCalls = {
  presign(args: Parameters<DriveSigner["presign"]>[0]): Promise<string>;
  copy(args: Parameters<DriveSigner["copy"]>[0]): Promise<"copied" | "changed">;
  prepareImage(image: ChatImage): Promise<boolean>;
  prepareImageSoon(image: ChatImage): Promise<void>;
  renderPage(r2Key: string, shape: PagePreviewShape): Promise<RenderedPagePreview>;
  liveFileUrl(file: LinkedFile): Promise<RpcResponse>;
};
export const outsideThrough = (
  host: DriveHostCalls,
  facts: { canSign: boolean; maxPutBytes: number | null; linkedFileCopiesAllowed: boolean; plan: { plan: BillingPlan; unlimited: boolean } | undefined },
): DriveOutside => {
  const absent = (): never => {
    throw new Error("Not available to a moved Drive");
  };
  return {
    signer: facts.canSign ? { presign: (args) => host.presign(args), copy: (args) => host.copy(args) } : null,
    maxPutBytes: facts.maxPutBytes,
    prepareImage: (image) => host.prepareImage(image),
    prepareImageSoon: (image) => void host.prepareImageSoon(image).catch(() => {}),
    renderPage: (key, shape) => host.renderPage(key, shape),
    liveFileUrl: async (file) => unwrapRpc(await host.liveFileUrl(file)) as DriveFileUrl,
    allowLinkedFileCopies: async () => facts.linkedFileCopiesAllowed,
    plan: () => facts.plan ?? absent(),
    endShares: absent,
  };
};
