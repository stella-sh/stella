import fs from "node:fs/promises";
import { nativeImage, type NativeImage } from "../../host/platform/index.ts";
import {
  EVIDENCE_THUMBNAIL_JPEG_QUALITY,
  EVIDENCE_THUMBNAIL_MAX_BYTES,
  evidenceThumbnailSize,
} from "@stella/contracts/chat-evidence-thumbnails";

const DECODE_MAX_BYTES = 16 * 1024 * 1024;
const PNG_HEADER_PROBE_BYTES = 4096;

const flattenOntoWhite = (image: NativeImage): NativeImage => {
  const size = image.getSize();
  const bitmap = image.toBitmap();
  let transparent = false;
  for (let index = 3; index < bitmap.length; index += 4) {
    const alpha = bitmap[index]!;
    if (alpha === 255) continue;
    transparent = true;
    const fill = 255 - alpha;
    bitmap[index - 3] = Math.min(255, bitmap[index - 3]! + fill);
    bitmap[index - 2] = Math.min(255, bitmap[index - 2]! + fill);
    bitmap[index - 1] = Math.min(255, bitmap[index - 1]! + fill);
    bitmap[index] = 255;
  }
  return transparent
    ? nativeImage.createFromBitmap(bitmap, { width: size.width, height: size.height })
    : image;
};

/** Returns true when a PNG buffer is guaranteed opaque (colorType 0 or 2 with no tRNS chunk before IDAT). */
const isOpaquePngHeader = (bytes: Uint8Array): boolean => {
  if (
    bytes.length < 33 ||
    bytes[0] !== 0x89 ||
    bytes[1] !== 0x50 ||
    bytes[2] !== 0x4e ||
    bytes[3] !== 0x47
  ) {
    return false;
  }
  // IHDR starts at offset 8 (4 len + 4 "IHDR" + 4 w + 4 h + 1 depth + 1 colorType = offset 25)
  const colorType = bytes[25]!;
  if (colorType !== 0 && colorType !== 2) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;
  while (offset + 8 <= bytes.length) {
    const len = view.getUint32(offset);
    const t0 = bytes[offset + 4]!;
    const t1 = bytes[offset + 5]!;
    const t2 = bytes[offset + 6]!;
    const t3 = bytes[offset + 7]!;
    // "tRNS"
    if (t0 === 0x74 && t1 === 0x52 && t2 === 0x4e && t3 === 0x53) return false;
    // "IDAT"
    if (t0 === 0x49 && t1 === 0x44 && t2 === 0x41 && t3 === 0x54) return true;
    offset += 12 + len;
  }
  return false;
};

const isFileOpaquePng = async (filePath: string): Promise<boolean> => {
  let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
  try {
    handle = await fs.open(filePath, "r");
    const head = Buffer.allocUnsafe(PNG_HEADER_PROBE_BYTES);
    const { bytesRead } = await handle.read(head, 0, PNG_HEADER_PROBE_BYTES, 0);
    return isOpaquePngHeader(head.subarray(0, bytesRead));
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => undefined);
  }
};

export const renderDesktopEvidenceThumbnail = async (
  filePath: string,
): Promise<Buffer | null> => {
  try {
    const stats = await fs.stat(filePath).catch(() => null);
    if (!stats?.isFile() || stats.size === 0 || stats.size > DECODE_MAX_BYTES) {
      return null;
    }

    if (typeof Bun?.Image === "function") {
      try {
        const meta = await new Bun.Image(filePath).metadata();
        const target = evidenceThumbnailSize(meta.width, meta.height);
        if (!target) return null;
        const needsResize = target.width < meta.width || target.height < meta.height;
        const guaranteedOpaque =
          meta.format === "jpeg" ||
          meta.format === "bmp" ||
          (meta.format === "png" && (await isFileOpaquePng(filePath)));

        if (guaranteedOpaque) {
          const pipeline = needsResize
            ? new Bun.Image(filePath).resize(target.width, target.height, { fit: "fill" })
            : new Bun.Image(filePath);
          const jpeg = await pipeline.jpeg({ quality: EVIDENCE_THUMBNAIL_JPEG_QUALITY }).buffer();
          return jpeg.byteLength > 0 && jpeg.byteLength <= EVIDENCE_THUMBNAIL_MAX_BYTES
            ? jpeg
            : null;
        }

        // Alpha-capable image: resize off-thread first to tiny target dimensions, then composite transparent pixels onto white.
        const shrunkPng = await (needsResize
          ? new Bun.Image(filePath).resize(target.width, target.height, { fit: "fill" })
          : new Bun.Image(filePath)
        )
          .png({ compressionLevel: 1 })
          .bytes();
        const shrunkImage = nativeImage.createFromBuffer(shrunkPng);
        const flattened = flattenOntoWhite(shrunkImage);
        const jpeg =
          flattened === shrunkImage
            ? await new Bun.Image(shrunkPng).jpeg({ quality: EVIDENCE_THUMBNAIL_JPEG_QUALITY }).buffer()
            : flattened.toJPEG(EVIDENCE_THUMBNAIL_JPEG_QUALITY);
        return jpeg.byteLength > 0 && jpeg.byteLength <= EVIDENCE_THUMBNAIL_MAX_BYTES
          ? jpeg
          : null;
      } catch {
        // Fall back to Photon path below for any format Bun.Image doesn't support.
      }
    }

    const bytes = await fs.readFile(filePath).catch(() => null);
    if (!bytes || bytes.byteLength === 0) return null;
    const image = nativeImage.createFromBuffer(bytes);
    if (image.isEmpty()) return null;
    const size = image.getSize();
    const target = evidenceThumbnailSize(size.width, size.height);
    if (!target) return null;
    const scaled =
      target.width < size.width
        ? image.resize({ width: target.width, height: target.height, quality: "good" })
        : image;
    const jpeg = flattenOntoWhite(scaled).toJPEG(EVIDENCE_THUMBNAIL_JPEG_QUALITY);
    return jpeg.byteLength > 0 && jpeg.byteLength <= EVIDENCE_THUMBNAIL_MAX_BYTES
      ? jpeg
      : null;
  } catch {
    return null;
  }
};
