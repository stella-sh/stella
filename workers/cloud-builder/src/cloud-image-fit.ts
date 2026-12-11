// workerd cannot host Photon: its Node build compiles WASM from bytes read off disk.

import {
  base64EncodedLength,
  formatImageResizeNote,
  type ImageCaps,
  imageFitPasses,
  imageFitsCaps,
} from "@stella/runtime/kernel/shared/image-caps.js";
import { detectImageMediaType } from "@stella/runtime/kernel/shared/image-payload.js";

export type FittedImage = {
  bytes: Uint8Array;
  mimeType: string;
  originalWidth: number;
  originalHeight: number;
  note?: string;
};

const u16be = (b: Uint8Array, i: number) => (b[i]! << 8) | b[i + 1]!;
const u16le = (b: Uint8Array, i: number) => b[i]! | (b[i + 1]! << 8);
const u24le = (b: Uint8Array, i: number) => b[i]! | (b[i + 1]! << 8) | (b[i + 2]! << 16);
const u32be = (b: Uint8Array, i: number) => ((b[i]! << 24) >>> 0) + ((b[i + 1]! << 16) | (b[i + 2]! << 8) | b[i + 3]!);
const u32le = (b: Uint8Array, i: number) => (b[i]! | (b[i + 1]! << 8) | (b[i + 2]! << 16) | ((b[i + 3]! << 24) >>> 0)) >>> 0;
const ascii = (b: Uint8Array, i: number, n: number) => String.fromCharCode(...b.subarray(i, i + n));

const jpegExifOrientation = (b: Uint8Array, segStart: number, segEnd: number): number => {
  // Payload after 0xFF 0xE1 <len:2> must start with "Exif\0\0"
  if (segEnd - segStart < 14) return 1;
  if (
    b[segStart] !== 0x45 ||
    b[segStart + 1] !== 0x78 ||
    b[segStart + 2] !== 0x69 ||
    b[segStart + 3] !== 0x66 ||
    b[segStart + 4] !== 0x00 ||
    b[segStart + 5] !== 0x00
  ) {
    return 1;
  }
  const tiff = segStart + 6;
  const little = b[tiff] === 0x49 && b[tiff + 1] === 0x49;
  const big = b[tiff] === 0x4d && b[tiff + 1] === 0x4d;
  if (!little && !big) return 1;
  const r16 = little ? u16le : u16be;
  const r32 = little ? u32le : u32be;
  if (r16(b, tiff + 2) !== 42) return 1;
  const ifdOffset = r32(b, tiff + 4);
  const ifd = tiff + ifdOffset;
  if (ifd + 2 > segEnd) return 1;
  const entries = r16(b, ifd);
  for (let n = 0; n < entries; n += 1) {
    const entry = ifd + 2 + n * 12;
    if (entry + 12 > segEnd) break;
    if (r16(b, entry) === 0x0112 && r16(b, entry + 2) === 3 && r32(b, entry + 4) === 1) {
      return r16(b, entry + 8);
    }
  }
  return 1;
};

export const readImageHeaderDimensions = (
  b: Uint8Array,
): { width: number; height: number } | null => {
  if (b.length >= 24 && b[0] === 0x89 && ascii(b, 1, 3) === "PNG" && ascii(b, 12, 4) === "IHDR") {
    const width = u32be(b, 16);
    const height = u32be(b, 20);
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (b.length >= 10 && ascii(b, 0, 4) === "GIF8") {
    const width = u16le(b, 6);
    const height = u16le(b, 8);
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (b.length >= 30 && ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 4) === "WEBP") {
    const chunk = ascii(b, 12, 4);
    let width = 0;
    let height = 0;
    if (chunk === "VP8 ") {
      width = u16le(b, 26) & 0x3fff;
      height = u16le(b, 28) & 0x3fff;
    } else if (chunk === "VP8L") {
      width = 1 + (((b[22]! & 0x3f) << 8) | b[21]!);
      height = 1 + (((b[24]! & 0x0f) << 10) | (b[23]! << 2) | ((b[22]! & 0xc0) >> 6));
    } else if (chunk === "VP8X") {
      width = 1 + u24le(b, 24);
      height = 1 + u24le(b, 27);
    }
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    let orientation = 1;
    while (i + 3 < b.length) {
      if (b[i] !== 0xff) return null;
      const marker = b[i + 1]!;
      if (marker === 0xff) {
        i += 1;
        continue;
      }
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
        if (marker === 0xd9) break;
        i += 2;
        continue;
      }
      const segLen = u16be(b, i + 2);
      if (segLen < 2) return null;
      const segEnd = Math.min(b.length, i + 2 + segLen);
      if (marker === 0xe1 && orientation === 1) {
        orientation = jpegExifOrientation(b, i + 4, segEnd);
      }
      const isFrame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isFrame && i + 8 < b.length) {
        const rawHeight = u16be(b, i + 5);
        const rawWidth = u16be(b, i + 7);
        if (rawWidth <= 0 || rawHeight <= 0) return null;
        return orientation >= 5 && orientation <= 8
          ? { width: rawHeight, height: rawWidth }
          : { width: rawWidth, height: rawHeight };
      }
      i += 2 + segLen;
    }
  }
  return null;
};

const streamOf = (bytes: Uint8Array): ReadableStream<Uint8Array> =>
  new Response(bytes).body as ReadableStream<Uint8Array>;

const dimensionsOf = async (
  images: ImagesBinding,
  bytes: Uint8Array,
): Promise<{ width: number; height: number } | null> => {
  const fast = readImageHeaderDimensions(bytes);
  if (fast) return fast;
  const info = await images.info(streamOf(bytes));
  if (!("width" in info) || !(info.width > 0) || !(info.height > 0)) {
    return null;
  }
  return { width: info.width, height: info.height };
};

export const fitImageWithImagesBinding = async (
  images: ImagesBinding,
  bytes: Uint8Array,
  mimeType: string,
  caps: ImageCaps,
): Promise<FittedImage | null> => {
  try {
    const original = await dimensionsOf(images, bytes);
    if (!original) return null;
    if (imageFitsCaps(caps, original.width, original.height, bytes.byteLength, mimeType)) {
      return {
        bytes,
        mimeType,
        originalWidth: original.width,
        originalHeight: original.height,
      };
    }
    const tried = new Map<string, Uint8Array | "too_large">();
    for (const pass of imageFitPasses(caps, original.width, original.height, mimeType)) {
      for (const encoding of pass.encodings) {
        const quality = encoding.format === "image/png" ? 0 : encoding.quality;
        const attemptKey = `${pass.width}x${pass.height}:${encoding.format}:${quality}`;
        const cached = tried.get(attemptKey);
        let encoded: Uint8Array;
        if (cached === "too_large") {
          if (pass.maxBytes <= caps.maxBytes) continue;
          const result = await images
            .input(streamOf(bytes))
            .transform({ width: pass.width, height: pass.height, fit: "scale-down" })
            .output(encoding.format === "image/png" ? { format: "image/png" } : { format: "image/jpeg", quality: encoding.quality });
          encoded = new Uint8Array(await result.response().arrayBuffer());
        } else if (cached) {
          if (base64EncodedLength(cached.byteLength) >= pass.maxBytes) continue;
          encoded = cached;
        } else {
          const result = await images
            .input(streamOf(bytes))
            .transform({ width: pass.width, height: pass.height, fit: "scale-down" })
            .output(encoding.format === "image/png" ? { format: "image/png" } : { format: "image/jpeg", quality: encoding.quality });
          encoded = new Uint8Array(await result.response().arrayBuffer());
          const encodedLen = base64EncodedLength(encoded.byteLength);
          if (encodedLen >= pass.maxBytes) {
            tried.set(attemptKey, encodedLen < caps.maxBytes ? encoded : "too_large");
            continue;
          }
        }
        if (base64EncodedLength(encoded.byteLength) >= pass.maxBytes) continue;
        const outputMimeType = detectImageMediaType(encoded);
        if (!outputMimeType) return null;
        const shown = (await dimensionsOf(images, encoded)) ?? { width: pass.width, height: pass.height };
        return {
          bytes: encoded,
          mimeType: outputMimeType,
          originalWidth: original.width,
          originalHeight: original.height,
          note: formatImageResizeNote({
            originalWidth: original.width,
            originalHeight: original.height,
            originalBytes: bytes.byteLength,
            originalMimeType: mimeType,
            width: shown.width,
            height: shown.height,
            bytes: encoded.byteLength,
            mimeType: outputMimeType,
          }),
        };
      }
    }
    return null;
  } catch {
    return null;
  }
};
