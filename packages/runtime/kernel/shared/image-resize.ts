import {
  base64EncodedLength,
  DEFAULT_JPEG_QUALITY,
  formatImageResizeNote,
  type ImageCaps,
  imageFitPasses,
  imageFitsCaps,
  SAFE_FALLBACK_MAX_BYTES,
  SAFE_FALLBACK_MAX_EDGE,
} from "./image-caps.js";
import { getExifOrientation } from "@stella/node-shared/shared/exif-orientation.js";
import {
  getVerifiedDecodedImage,
  imageBytesKey,
  rememberVerifiedDecodedImage,
} from "./photon.js";
import { detectImageMediaType } from "./image-payload.js";
import { withOpenPicture } from "./open-picture.js";

export type ImageResizeOptions = Partial<ImageCaps>;

export interface ResizedImage {
  data: string;
  mimeType: string;
  originalWidth: number;
  originalHeight: number;
  width: number;
  height: number;
  wasResized: boolean;
}

const DEFAULT_OPTIONS: ImageCaps = {
  maxWidth: SAFE_FALLBACK_MAX_EDGE,
  maxHeight: SAFE_FALLBACK_MAX_EDGE,
  maxBytes: SAFE_FALLBACK_MAX_BYTES,
  jpegQuality: DEFAULT_JPEG_QUALITY,
};

const MAX_RESIZE_CACHE_ENTRIES = 16;
const MAX_RESIZE_CACHE_CHARS = 16 * 1024 * 1024;
const resizeCache = new Map<string, ResizedImage>();
let resizeCacheChars = 0;

const capsCacheKey = (opts: ImageCaps): string =>
  `${opts.maxWidth}x${opts.maxHeight}:${opts.maxBytes}:${opts.jpegQuality}:${opts.targetBytes ?? ""}:${opts.minEdge ?? ""}:${opts.photoEdge ?? ""}`;

const getCachedResize = (key: string): ResizedImage | undefined => {
  const entry = resizeCache.get(key);
  if (!entry) return undefined;
  resizeCache.delete(key);
  resizeCache.set(key, entry);
  return entry;
};

const rememberCachedResize = (key: string, value: ResizedImage): void => {
  const size = value.data.length;
  if (size > MAX_RESIZE_CACHE_CHARS / 2) return;
  const existing = resizeCache.get(key);
  if (existing) {
    resizeCacheChars -= existing.data.length;
    resizeCache.delete(key);
  }
  resizeCache.set(key, value);
  resizeCacheChars += size;
  while (
    resizeCache.size > MAX_RESIZE_CACHE_ENTRIES ||
    resizeCacheChars > MAX_RESIZE_CACHE_CHARS
  ) {
    const oldestKey = resizeCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = resizeCache.get(oldestKey);
    if (oldest) resizeCacheChars -= oldest.data.length;
    resizeCache.delete(oldestKey);
  }
};

interface EncodedBytesCandidate {
  bytes: Uint8Array;
  encodedSize: number;
  mimeType: string;
}

const toBase64 = (bytes: Uint8Array): string =>
  Buffer.isBuffer(bytes)
    ? bytes.toString("base64")
    : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");

export const resizeImage = async (
  inputBytes: Uint8Array,
  mimeType: string,
  options?: ImageResizeOptions,
): Promise<ResizedImage | null> => {
  const opts: ImageCaps = { ...DEFAULT_OPTIONS, ...options };
  const inputKey = imageBytesKey(inputBytes);
  const fullCacheKey = `${inputKey}|${mimeType}|${capsCacheKey(opts)}`;
  const cached = getCachedResize(fullCacheKey);
  if (cached) {
    return { ...cached };
  }

  const verified = getVerifiedDecodedImage(inputKey);
  if (verified) {
    const orientation = getExifOrientation(inputBytes);
    const swapped = orientation >= 5 && orientation <= 8;
    const orientedWidth = swapped ? verified.height : verified.width;
    const orientedHeight = swapped ? verified.width : verified.height;
    if (
      imageFitsCaps(opts, orientedWidth, orientedHeight, inputBytes.byteLength, mimeType)
    ) {
      const format = mimeType.split("/")[1] ?? "png";
      const result: ResizedImage = {
        data: toBase64(inputBytes),
        mimeType: mimeType || `image/${format}`,
        originalWidth: orientedWidth,
        originalHeight: orientedHeight,
        width: orientedWidth,
        height: orientedHeight,
        wasResized: false,
      };
      rememberCachedResize(fullCacheKey, result);
      return { ...result };
    }
  }

  return withOpenPicture(inputBytes, async (picture) => {
    const { width: originalWidth, height: originalHeight } = picture;
    const rememberDecoded = () => {
      const detected = detectImageMediaType(inputBytes);
      if (!detected) return;
      rememberVerifiedDecodedImage(inputKey, {
        mimeType: detected,
        width: picture.encodedWidth,
        height: picture.encodedHeight,
      });
    };

    if (
      detectImageMediaType(inputBytes) &&
      imageFitsCaps(opts, originalWidth, originalHeight, inputBytes.byteLength, mimeType)
    ) {
      await picture.assertDecodes();
      rememberDecoded();
      const result: ResizedImage = {
        data: toBase64(inputBytes),
        mimeType: mimeType || "image/png",
        originalWidth,
        originalHeight,
        width: originalWidth,
        height: originalHeight,
        wasResized: false,
      };
      rememberCachedResize(fullCacheKey, result);
      return { ...result };
    }

    const triedCandidates = new Map<string, EncodedBytesCandidate>();

    const encodeJpegAt = async (
      width: number,
      height: number,
      quality: number,
    ): Promise<EncodedBytesCandidate> => {
      const encKey = `${width}x${height}:${quality}`;
      const existing = triedCandidates.get(encKey);
      if (existing) return existing;
      const encodedBytes = await picture.jpeg(width, height, quality);
      const candidate: EncodedBytesCandidate = {
        bytes: encodedBytes,
        encodedSize: base64EncodedLength(encodedBytes.byteLength),
        mimeType: "image/jpeg",
      };
      triedCandidates.set(encKey, candidate);
      return candidate;
    };

    const encodePngAt = async (
      width: number,
      height: number,
      maxBase64Bytes: number,
    ): Promise<EncodedBytesCandidate | null> => {
      const maxRawBytes = Math.floor(((maxBase64Bytes - 1) / 4) * 3);
      const encodedBytes = await picture.png(width, height, maxRawBytes);
      if (!encodedBytes) return null;
      const encodedSize = base64EncodedLength(encodedBytes.byteLength);
      return encodedSize < maxBase64Bytes
        ? { bytes: encodedBytes, encodedSize, mimeType: "image/png" }
        : null;
    };

    const acceptCandidate = (
      candidate: EncodedBytesCandidate,
      width: number,
      height: number,
    ): ResizedImage => {
      const outMime = candidate.mimeType as "image/png" | "image/jpeg";
      rememberDecoded();
      rememberVerifiedDecodedImage(imageBytesKey(candidate.bytes), {
        mimeType: outMime,
        width,
        height,
      });
      const result: ResizedImage = {
        data: toBase64(candidate.bytes),
        mimeType: candidate.mimeType,
        originalWidth,
        originalHeight,
        width,
        height,
        wasResized: true,
      };
      rememberCachedResize(fullCacheKey, result);
      return { ...result };
    };

    for (const pass of imageFitPasses(opts, originalWidth, originalHeight, mimeType)) {
      const encodings = pass.encodings;
      let idx = 0;
      while (idx < encodings.length) {
        const encoding = encodings[idx]!;
        if (encoding.format === "image/png") {
          const candidate = await encodePngAt(pass.width, pass.height, pass.maxBytes);
          if (candidate) {
            return acceptCandidate(candidate, pass.width, pass.height);
          }
          idx += 1;
          continue;
        }

        let runEnd = idx + 1;
        while (runEnd < encodings.length) {
          const prev = encodings[runEnd - 1]!;
          const next = encodings[runEnd]!;
          if (
            next.format === "image/jpeg" &&
            prev.format === "image/jpeg" &&
            next.quality < prev.quality
          ) {
            runEnd += 1;
          } else {
            break;
          }
        }

        if (runEnd - idx >= 2) {
          const lowest = encodings[runEnd - 1] as { format: "image/jpeg"; quality: number };
          const lowestCandidate = await encodeJpegAt(pass.width, pass.height, lowest.quality);
          if (lowestCandidate.encodedSize >= pass.maxBytes) {
            idx = runEnd;
            continue;
          }
          for (let k = idx; k < runEnd - 1; k += 1) {
            const q = (encodings[k] as { format: "image/jpeg"; quality: number }).quality;
            const candidate = await encodeJpegAt(pass.width, pass.height, q);
            if (candidate.encodedSize < pass.maxBytes) {
              return acceptCandidate(candidate, pass.width, pass.height);
            }
          }
          return acceptCandidate(lowestCandidate, pass.width, pass.height);
        }

        const candidate = await encodeJpegAt(pass.width, pass.height, encoding.quality);
        if (candidate.encodedSize < pass.maxBytes) {
          return acceptCandidate(candidate, pass.width, pass.height);
        }
        idx += 1;
      }
    }

    return null;
  });
};

export const formatDimensionNote = (
  result: ResizedImage,
  original: { bytes: number; mimeType: string },
): string | undefined => {
  if (!result.wasResized) {
    return undefined;
  }
  return formatImageResizeNote({
    originalWidth: result.originalWidth,
    originalHeight: result.originalHeight,
    originalBytes: original.bytes,
    originalMimeType: original.mimeType,
    width: result.width,
    height: result.height,
    bytes: Buffer.byteLength(result.data, "base64"),
    mimeType: result.mimeType,
  });
};
