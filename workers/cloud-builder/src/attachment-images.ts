import {
  base64EncodedLength,
  DURABLE_OBJECT_READ_IMAGE_CAPS,
  imageFitsCaps,
  READ_IMAGE_MAX_SOURCE_BYTES,
} from "@stella/runtime/kernel/shared/image-caps.js";
import { fitImageWithImagesBinding } from "./cloud-image-fit.js";
import { ownerConversationImagesPrefix } from "./conversation-images.js";
import { sha256Hex } from "./hash.js";
import { copyR2Object, r2Signer } from "./r2-presign.js";

export type AttachmentImagesEnv = Pick<
  Cloudflare.Env,
  "DRIVE" | "R2_DRIVE_BUCKET" | "R2_ACCESS_KEY_ID" | "R2_SECRET_ACCESS_KEY" | "R2_S3_ENDPOINT"
> & { IMAGES?: Cloudflare.Env["IMAGES"] };

export type PreparedAttachmentImage = {
  key: string;
  mimeType: string;
  via: "ready" | "copied" | "fitted";
};

const MODEL_IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);

/** Enough of the file to reach a JPEG's frame header past a large EXIF block. */
const HEADER_BYTES = 256 * 1024;

export const attachmentImageKey = async (ownerId: string, driveKey: string): Promise<string> =>
  `${await ownerConversationImagesPrefix(ownerId)}attachments/${await sha256Hex(driveKey)}`;

const u16be = (b: Uint8Array, i: number) => (b[i]! << 8) | b[i + 1]!;
const u16le = (b: Uint8Array, i: number) => b[i]! | (b[i + 1]! << 8);
const u24le = (b: Uint8Array, i: number) => b[i]! | (b[i + 1]! << 8) | (b[i + 2]! << 16);
const u32be = (b: Uint8Array, i: number) => ((b[i]! << 24) >>> 0) + ((b[i + 1]! << 16) | (b[i + 2]! << 8) | b[i + 3]!);
const ascii = (b: Uint8Array, i: number, n: number) => String.fromCharCode(...b.subarray(i, i + n));

export const imageHeaderInfo = (b: Uint8Array): { mimeType: string; width: number; height: number } | null => {
  if (b.length >= 24 && b[0] === 0x89 && ascii(b, 1, 3) === "PNG" && ascii(b, 12, 4) === "IHDR") {
    return { mimeType: "image/png", width: u32be(b, 16), height: u32be(b, 20) };
  }
  if (b.length >= 10 && ascii(b, 0, 4) === "GIF8") {
    return { mimeType: "image/gif", width: u16le(b, 6), height: u16le(b, 8) };
  }
  if (b.length >= 30 && ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 4) === "WEBP") {
    const chunk = ascii(b, 12, 4);
    if (chunk === "VP8 ") return { mimeType: "image/webp", width: u16le(b, 26) & 0x3fff, height: u16le(b, 28) & 0x3fff };
    if (chunk === "VP8L") {
      return {
        mimeType: "image/webp",
        width: 1 + (((b[22]! & 0x3f) << 8) | b[21]!),
        height: 1 + (((b[24]! & 0x0f) << 10) | (b[23]! << 2) | ((b[22]! & 0xc0) >> 6)),
      };
    }
    if (chunk === "VP8X") return { mimeType: "image/webp", width: 1 + u24le(b, 24), height: 1 + u24le(b, 27) };
    return null;
  }
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) return null;
      const marker = b[i + 1]!;
      if (marker === 0xff) {
        i += 1;
        continue;
      }
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
        i += 2;
        continue;
      }
      const isFrame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isFrame) return { mimeType: "image/jpeg", width: u16be(b, i + 7), height: u16be(b, i + 5) };
      i += 2 + u16be(b, i + 2);
    }
  }
  return null;
};

const FIT_SLOTS = 2;
let fitting = 0;
const fitWaiters: Array<() => void> = [];
const withFitSlot = async <T>(work: () => Promise<T>): Promise<T> => {
  while (fitting >= FIT_SLOTS) await new Promise<void>((resolve) => fitWaiters.push(resolve));
  fitting += 1;
  try {
    return await work();
  } finally {
    fitting -= 1;
    fitWaiters.shift()?.();
  }
};

const bytesOf = async (object: R2ObjectBody): Promise<Uint8Array> => new Uint8Array(await object.arrayBuffer());

const inFlightPrepare = new Map<string, Promise<PreparedAttachmentImage | null>>();

export const prepareAttachmentImage = async (
  env: AttachmentImagesEnv,
  args: {
    ownerId: string;
    driveKey: string;
    contentType: string;
    sizeBytes: number;
    assumeMissing?: boolean;
  },
): Promise<PreparedAttachmentImage | null> => {
  const bucket = env.DRIVE;
  if (!bucket) return null;
  const key = await attachmentImageKey(args.ownerId, args.driveKey);
  // The shared prepare may belong to another Durable Object that has since gone (workerd then rejects the wait);
  // sharing is only a saving, so on any failure this call prepares the image itself.
  const pending = inFlightPrepare.get(key);
  if (pending) {
    const shared = await pending.then(
      (prepared) => ({ prepared }),
      () => null,
    );
    if (shared) return shared.prepared;
  }
  const work = prepareAttachmentImageUncached(env, bucket, key, args).finally(() => {
    if (inFlightPrepare.get(key) === work) inFlightPrepare.delete(key);
  });
  inFlightPrepare.set(key, work);
  return await work;
};

const prepareAttachmentImageUncached = async (
  env: AttachmentImagesEnv,
  bucket: R2Bucket,
  key: string,
  args: {
    ownerId: string;
    driveKey: string;
    contentType: string;
    sizeBytes: number;
    assumeMissing?: boolean;
  },
): Promise<PreparedAttachmentImage | null> => {
  if (!args.assumeMissing) {
    const existing = await bucket.head(key);
    const existingType = existing?.httpMetadata?.contentType;
    if (existing && existingType && MODEL_IMAGE_TYPES.has(existingType)) {
      return { key, mimeType: existingType, via: "ready" };
    }
  }
  const caps = DURABLE_OBJECT_READ_IMAGE_CAPS;
  const byteCap = caps.targetBytes ?? caps.maxBytes;
  let preloadedBytes: Uint8Array | null = null;

  if (base64EncodedLength(args.sizeBytes) < byteCap) {
    const header = await bucket.get(args.driveKey, { range: { offset: 0, length: HEADER_BYTES } });
    if (!header) return null;
    const headerBytes = await bytesOf(header);
    const isWhole = headerBytes.byteLength === header.size;
    if (isWhole) preloadedBytes = headerBytes;
    const info = imageHeaderInfo(headerBytes);
    if (
      info &&
      MODEL_IMAGE_TYPES.has(info.mimeType) &&
      imageFitsCaps(caps, info.width, info.height, args.sizeBytes, info.mimeType)
    ) {
      if (isWhole) {
        await bucket.put(key, headerBytes, { httpMetadata: { contentType: info.mimeType } });
        return { key, mimeType: info.mimeType, via: "copied" };
      }
      const signer = r2Signer(env, env.R2_DRIVE_BUCKET);
      if (signer) {
        const needsTypeReplace = header.httpMetadata?.contentType !== info.mimeType;
        try {
          await copyR2Object(signer, {
            from: args.driveKey,
            to: key,
            ...(needsTypeReplace ? { contentType: info.mimeType } : {}),
          });
          return { key, mimeType: info.mimeType, via: "copied" };
        } catch {
          // Fall through to direct copy if S3 server-side copy fails.
        }
      }
      const whole = await bucket.get(args.driveKey);
      if (!whole) return null;
      await bucket.put(key, await bytesOf(whole), { httpMetadata: { contentType: info.mimeType } });
      return { key, mimeType: info.mimeType, via: "copied" };
    }
  }

  const images = env.IMAGES;
  if (!images || args.sizeBytes > READ_IMAGE_MAX_SOURCE_BYTES) return null;
  return await withFitSlot(async () => {
    let sourceBytes = preloadedBytes;
    if (!sourceBytes) {
      const whole = await bucket.get(args.driveKey);
      if (!whole) return null;
      sourceBytes = await bytesOf(whole);
    }
    const fitted = await fitImageWithImagesBinding(images, sourceBytes, args.contentType, caps).catch(() => null);
    if (!fitted || !MODEL_IMAGE_TYPES.has(fitted.mimeType)) return null;
    await bucket.put(key, fitted.bytes, { httpMetadata: { contentType: fitted.mimeType } });
    return { key, mimeType: fitted.mimeType, via: "fitted" as const };
  });
};
