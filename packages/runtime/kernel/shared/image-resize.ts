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
import {
  applyExifOrientation,
  getExifOrientation,
} from "@stella/node-shared/shared/exif-orientation.js";
import {
  getVerifiedDecodedImage,
  imageBytesKey,
  loadPhoton,
  rememberVerifiedDecodedImage,
} from "./photon.js";
import { encodePngBounded } from "./png-encode.js";
import { detectImageMediaType } from "./image-payload.js";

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

  // Fast path: when the exact bytes were already verified by Photon (e.g.
  // decodeAndValidateImage right before resizeImage) and fit the caps, skip
  // re-decoding pixels through WASM entirely.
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

  const photon = await loadPhoton();
  if (!photon) {
    return null;
  }

  let image:
    | ReturnType<typeof photon.PhotonImage.new_from_byteslice>
    | undefined;
  let currentResized:
    | ReturnType<typeof photon.PhotonImage.new_from_byteslice>
    | undefined;
  try {
    const rawImage = photon.PhotonImage.new_from_byteslice(inputBytes);
    const rawWidth = rawImage.get_width();
    const rawHeight = rawImage.get_height();
    const detected = detectImageMediaType(inputBytes);
    if (detected && rawWidth > 0 && rawHeight > 0) {
      rememberVerifiedDecodedImage(inputKey, {
        mimeType: detected,
        width: rawWidth,
        height: rawHeight,
      });
    }
    image = applyExifOrientation(photon, rawImage, inputBytes);
    if (image !== rawImage) rawImage.free();

    const originalWidth = image.get_width();
    const originalHeight = image.get_height();
    const format = mimeType.split("/")[1] ?? "png";

    if (
      imageFitsCaps(opts, originalWidth, originalHeight, inputBytes.byteLength, mimeType)
    ) {
      const result: ResizedImage = {
        data: toBase64(inputBytes),
        mimeType: mimeType || `image/${format}`,
        originalWidth,
        originalHeight,
        width: originalWidth,
        height: originalHeight,
        wasResized: false,
      };
      rememberCachedResize(fullCacheKey, result);
      return { ...result };
    }

    // Reuse the resized PhotonImage across adjacent passes of the same
    // dimensions (e.g. PNG target pass immediately followed by JPEG target
    // pass at identical width/height) and remember already-encoded candidates
    // so ceiling passes never re-encode the same (w, h, format, quality).
    let currentW = -1;
    let currentH = -1;
    let currentRawPixels: Uint8Array | null = null;
    const triedCandidates = new Map<string, EncodedBytesCandidate>();
    // Track PNG passes that already aborted at a given byte ceiling so we
    // don't repeat bounded PNG encodes at <= that same ceiling.
    const failedPngCap = new Map<string, number>();

    const ensureTargetImage = (width: number, height: number) => {
      if (width !== originalWidth || height !== originalHeight) {
        if (!currentResized || currentW !== width || currentH !== height) {
          currentResized?.free();
          currentResized = photon.resize(
            image!,
            width,
            height,
            photon.SamplingFilter.Lanczos3,
          );
          currentW = width;
          currentH = height;
          currentRawPixels = null;
        }
        return currentResized;
      }
      if (currentW !== originalWidth || currentH !== originalHeight) {
        currentRawPixels = null;
      }
      return image!;
    };

    const encodeJpegAt = (
      width: number,
      height: number,
      quality: number,
    ): EncodedBytesCandidate => {
      const encKey = `${width}x${height}:jpg:${quality}`;
      const existing = triedCandidates.get(encKey);
      if (existing) return existing;
      const targetImage = ensureTargetImage(width, height);
      const encodedBytes = targetImage.get_bytes_jpeg(quality);
      const candidate: EncodedBytesCandidate = {
        bytes: encodedBytes,
        encodedSize: base64EncodedLength(encodedBytes.byteLength),
        mimeType: "image/jpeg",
      };
      triedCandidates.set(encKey, candidate);
      return candidate;
    };

    const encodePngAt = (
      width: number,
      height: number,
      maxBase64Bytes: number,
    ): EncodedBytesCandidate | null => {
      const encKey = `${width}x${height}:png`;
      const existing = triedCandidates.get(encKey);
      if (existing) {
        return existing.encodedSize < maxBase64Bytes ? existing : null;
      }
      const prevFailedCap = failedPngCap.get(encKey);
      if (prevFailedCap !== undefined && maxBase64Bytes <= prevFailedCap) {
        return null;
      }
      // Strict upper bound on raw byte length whose base64 length is < maxBase64Bytes.
      const maxRawBytes = Math.floor(((maxBase64Bytes - 1) / 4) * 3);
      const targetImage = ensureTargetImage(width, height);
      currentRawPixels ??= targetImage.get_raw_pixels();
      const encodedBytes = encodePngBounded(
        currentRawPixels,
        targetImage.get_width(),
        targetImage.get_height(),
        maxRawBytes,
      );
      if (!encodedBytes) {
        failedPngCap.set(encKey, Math.max(prevFailedCap ?? 0, maxBase64Bytes));
        return null;
      }
      const candidate: EncodedBytesCandidate = {
        bytes: encodedBytes,
        encodedSize: base64EncodedLength(encodedBytes.byteLength),
        mimeType: "image/png",
      };
      triedCandidates.set(encKey, candidate);
      return candidate.encodedSize < maxBase64Bytes ? candidate : null;
    };

    const acceptCandidate = (
      candidate: EncodedBytesCandidate,
      width: number,
      height: number,
    ): ResizedImage => {
      const outMime = candidate.mimeType as "image/png" | "image/jpeg";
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
          const candidate = encodePngAt(pass.width, pass.height, pass.maxBytes);
          if (candidate) {
            return acceptCandidate(candidate, pass.width, pass.height);
          }
          idx += 1;
          continue;
        }

        // Collect a contiguous descending-quality JPEG run (e.g. [90, 85, 80]).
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

        // Probe the lowest quality in the run first: if even it exceeds
        // pass.maxBytes, every higher quality in the run is guaranteed larger
        // and can be skipped without encoding.
        if (runEnd - idx >= 2) {
          const lowest = encodings[runEnd - 1] as { format: "image/jpeg"; quality: number };
          const lowestCandidate = encodeJpegAt(pass.width, pass.height, lowest.quality);
          if (lowestCandidate.encodedSize >= pass.maxBytes) {
            idx = runEnd;
            continue;
          }
          // Lowest fits — evaluate higher qualities in original priority order
          // so the highest fitting quality is returned (exact same output).
          for (let k = idx; k < runEnd - 1; k += 1) {
            const q = (encodings[k] as { format: "image/jpeg"; quality: number }).quality;
            const candidate = encodeJpegAt(pass.width, pass.height, q);
            if (candidate.encodedSize < pass.maxBytes) {
              return acceptCandidate(candidate, pass.width, pass.height);
            }
          }
          return acceptCandidate(lowestCandidate, pass.width, pass.height);
        }

        const candidate = encodeJpegAt(pass.width, pass.height, encoding.quality);
        if (candidate.encodedSize < pass.maxBytes) {
          return acceptCandidate(candidate, pass.width, pass.height);
        }
        idx += 1;
      }
    }

    return null;
  } catch {
    return null;
  } finally {
    currentResized?.free();
    if (image) {
      image.free();
    }
  }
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
