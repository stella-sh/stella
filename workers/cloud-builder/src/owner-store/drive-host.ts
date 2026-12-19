import { RpcTarget } from "cloudflare:workers";
import { prepareAttachmentImage } from "../attachment-images.js";
import { renderDrivePagePreview } from "../drive-page-preview.js";
import { liveFileUrl } from "../linked-file.js";
import { copyR2Object, presignR2Url, R2CopyPreconditionError, r2Signer } from "../r2-presign.js";
import { R2_PROXY_MAX_PUT_BYTES } from "../r2-proxy.js";
import { billingPlan } from "./domains/billing.js";
import { allowLinkedFileCopies } from "./domains/linked-file-copies.js";
import { endDriveFileShares, removeEndedShareCopies } from "./domains/shares.js";
import type { ChatImage, DriveHostCalls, DriveOutside, DriveSigner } from "./drive-outside.js";
import { toBackendError } from "./errors.js";
import type { OwnerContext } from "./registry.js";

const signerOf = ({ env }: Pick<OwnerContext, "env">): DriveSigner | null => {
  const signer = r2Signer(env, env.R2_DRIVE_BUCKET);
  return signer && {
    presign: (args) => presignR2Url(signer, args),
    copy: async (args) => {
      try {
        await copyR2Object(signer, args);
        return "copied";
      } catch (error) {
        if (error instanceof R2CopyPreconditionError) return "changed";
        throw error;
      }
    },
  };
};

const prepare = ({ env, ownerId }: OwnerContext, { r2Key, ...image }: ChatImage) =>
  prepareAttachmentImage(env, { ownerId, driveKey: r2Key, ...image });
const prepareSoon = async (ctx: OwnerContext, image: ChatImage): Promise<void> => {
  const started = Date.now();
  try {
    const prepared = await prepare(ctx, image);
    console.info(
      JSON.stringify({
        event: "drive_chat_image_prepared",
        via: prepared?.via ?? "unusable",
        sizeBytes: image.sizeBytes,
        ms: Date.now() - started,
      }),
    );
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: "drive_chat_image_prepare_failed",
        message: error instanceof Error ? error.message : String(error),
      }),
    );
  }
};

/** The outside of a Drive in the account's own database. */
export const driveOutside = (ctx: OwnerContext): DriveOutside => ({
  signer: signerOf(ctx),
  maxPutBytes: ctx.env.R2_ACCESS_KEY_ID?.trim() && ctx.env.R2_SECRET_ACCESS_KEY?.trim() ? null : R2_PROXY_MAX_PUT_BYTES,
  prepareImage: async (image) => !!(await prepare(ctx, image)),
  prepareImageSoon: (image) => void prepareSoon(ctx, image),
  renderPage: (key, shape) => renderDrivePagePreview(ctx.env, ctx.ownerId, key, shape),
  liveFileUrl: (file) => liveFileUrl(ctx, file),
  allowLinkedFileCopies: () => allowLinkedFileCopies(ctx),
  plan: () => billingPlan(ctx),
  endShares: (targets) => removeEndedShareCopies(ctx, endDriveFileShares(ctx, targets)),
});

/** The same for a moved Drive, handed over with each call. Nothing here outlives that call but `prepareImageSoon`. */
export class DriveHost extends RpcTarget implements DriveHostCalls {
  #ctx: OwnerContext;
  #outside: DriveOutside;
  constructor(ctx: OwnerContext) {
    super();
    this.#ctx = ctx;
    this.#outside = driveOutside(ctx);
  }
  facts() {
    return { canSign: !!this.#outside.signer, maxPutBytes: this.#outside.maxPutBytes };
  }
  #signer() {
    if (!this.#outside.signer) throw new Error("Drive storage unavailable");
    return this.#outside.signer;
  }
  presign(args: Parameters<DriveSigner["presign"]>[0]) {
    return this.#signer().presign(args);
  }
  copy(args: Parameters<DriveSigner["copy"]>[0]) {
    return this.#signer().copy(args);
  }
  prepareImage(image: ChatImage) {
    return this.#outside.prepareImage(image);
  }
  async prepareImageSoon(image: ChatImage) {
    const work = prepareSoon(this.#ctx, image);
    this.#ctx.waitUntil?.(work);
  }
  renderPage(...args: Parameters<DriveHostCalls["renderPage"]>) {
    return this.#outside.renderPage(...args);
  }
  async liveFileUrl(file: Parameters<DriveHostCalls["liveFileUrl"]>[0]) {
    try {
      return { ok: true as const, value: await this.#outside.liveFileUrl(file) };
    } catch (error) {
      return { ok: false as const, error: toBackendError(error) };
    }
  }
}
