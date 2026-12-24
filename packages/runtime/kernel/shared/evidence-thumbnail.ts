import {
  EVIDENCE_THUMBNAIL_JPEG_QUALITY,
  EVIDENCE_THUMBNAIL_MAX_BYTES,
  EVIDENCE_THUMBNAIL_SOURCE_MAX_BYTES,
  evidenceThumbnailSize,
} from "@stella/contracts/chat-evidence-thumbnails";
import { detectImageMediaType } from "./image-payload.js";
import { withOpenPicture } from "./open-picture.js";
import { imageBytesKey, loadPhoton, type PhotonImageType } from "./photon.js";

const MAX_THUMBNAIL_CACHE_ENTRIES = 32;
const MAX_THUMBNAIL_CACHE_BYTES = 2 * 1024 * 1024;
const thumbnailCache = new Map<string, Uint8Array>();
let thumbnailCacheBytes = 0;

const getCachedThumbnail = (key: string): Uint8Array | undefined => {
  const entry = thumbnailCache.get(key);
  if (!entry) return undefined;
  thumbnailCache.delete(key);
  thumbnailCache.set(key, entry);
  return entry;
};

const rememberThumbnail = (key: string, jpeg: Uint8Array): void => {
  if (jpeg.byteLength > MAX_THUMBNAIL_CACHE_BYTES / 2) return;
  const existing = thumbnailCache.get(key);
  if (existing) {
    thumbnailCacheBytes -= existing.byteLength;
    thumbnailCache.delete(key);
  }
  thumbnailCache.set(key, jpeg);
  thumbnailCacheBytes += jpeg.byteLength;
  while (
    thumbnailCache.size > MAX_THUMBNAIL_CACHE_ENTRIES ||
    thumbnailCacheBytes > MAX_THUMBNAIL_CACHE_BYTES
  ) {
    const oldestKey = thumbnailCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = thumbnailCache.get(oldestKey);
    if (oldest) thumbnailCacheBytes -= oldest.byteLength;
    thumbnailCache.delete(oldestKey);
  }
};

const flattenOntoWhite = (pixels: Uint8Array): boolean => {
  let transparent = false;
  for (let index = 3; index < pixels.length; index += 4) {
    const alpha = pixels[index]!;
    if (alpha === 255) continue;
    transparent = true;
    const keep = alpha / 255;
    const fill = 255 * (1 - keep);
    pixels[index - 3] = Math.round(pixels[index - 3]! * keep + fill);
    pixels[index - 2] = Math.round(pixels[index - 2]! * keep + fill);
    pixels[index - 1] = Math.round(pixels[index - 1]! * keep + fill);
    pixels[index] = 255;
  }
  return transparent;
};

const encodeOnWhite = async (png: Uint8Array): Promise<Uint8Array | null> => {
  const photon = await loadPhoton();
  if (!photon) return null;
  const image = photon.PhotonImage.new_from_byteslice(png);
  let flattened: PhotonImageType | undefined;
  try {
    const pixels = image.get_raw_pixels();
    if (flattenOntoWhite(pixels)) {
      flattened = new photon.PhotonImage(pixels, image.get_width(), image.get_height());
    }
    return (flattened ?? image).get_bytes_jpeg(EVIDENCE_THUMBNAIL_JPEG_QUALITY);
  } finally {
    flattened?.free();
    image.free();
  }
};

export const renderEvidenceThumbnail = async (
  bytes: Uint8Array,
): Promise<Uint8Array | null> => {
  if (bytes.byteLength === 0 || bytes.byteLength > EVIDENCE_THUMBNAIL_SOURCE_MAX_BYTES) {
    return null;
  }
  const cacheKey = imageBytesKey(bytes);
  const cached = getCachedThumbnail(cacheKey);
  if (cached) return cached;
  const jpeg = await withOpenPicture(bytes, async (picture) => {
    const size = evidenceThumbnailSize(picture.width, picture.height);
    if (!size) return null;
    if (detectImageMediaType(bytes) === "image/jpeg") {
      return picture.jpeg(size.width, size.height, EVIDENCE_THUMBNAIL_JPEG_QUALITY);
    }
    const shrunk = await picture.png(size.width, size.height, EVIDENCE_THUMBNAIL_SOURCE_MAX_BYTES);
    return shrunk && encodeOnWhite(shrunk);
  });
  if (!jpeg || jpeg.byteLength === 0 || jpeg.byteLength > EVIDENCE_THUMBNAIL_MAX_BYTES) {
    return null;
  }
  rememberThumbnail(cacheKey, jpeg);
  return jpeg;
};
