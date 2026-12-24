import { isImageRef } from "./image-ref.js";
import type { ImageContent, Message, TextContent } from "@earendil-works/pi-ai";
import { ANTHROPIC_DIRECT_MAX_IMAGE_BASE64_BYTES } from "./image-caps.js";

export type SupportedImageMediaType =
  | "image/png"
  | "image/jpeg"
  | "image/gif"
  | "image/webp";

const SUPPORTED_MEDIA_TYPES: readonly SupportedImageMediaType[] = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
];

export const MAX_IMAGE_BASE64_BYTES = ANTHROPIC_DIRECT_MAX_IMAGE_BASE64_BYTES;

const DATA_URL_PREFIX_RE = /^data:([^;,]+)(;base64)?,/i;
const DATA_URL_BASE64_HEADER_RE = /^data:([^;,]+);base64$/i;
const MAX_DATA_URL_HEADER_LEN = 128;

export interface ParsedBase64DataUrl {
  mimeType: string;
  base64Start: number;
  base64Length: number;
}

export const parseBase64DataUrl = (url: string): ParsedBase64DataUrl | null => {
  if (url.length < 15) return null;
  const c0 = url.charCodeAt(0);
  if (c0 !== 0x64 && c0 !== 0x44) return null; // 'd' | 'D'
  const comma = url.indexOf(",");
  if (comma <= 12 || comma > MAX_DATA_URL_HEADER_LEN || comma === url.length - 1) {
    return null;
  }
  const match = DATA_URL_BASE64_HEADER_RE.exec(url.slice(0, comma));
  if (!match) return null;
  return {
    mimeType: match[1]!.trim().toLowerCase(),
    base64Start: comma + 1,
    base64Length: url.length - comma - 1,
  };
};

export const detectImageMediaType = (
  bytes: Uint8Array,
): SupportedImageMediaType | null => {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return "image/gif";
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
};

export type ConvertibleImageMediaType = "image/heic" | "image/bmp";

const HEIC_BRANDS = new Set(["heic", "heix", "heim", "heis", "hevc", "hevx", "mif1", "msf1"]);

/** Pictures no model reads as they are; they need converting before they are sent. */
export const detectConvertibleImageType = (
  bytes: Uint8Array,
): ConvertibleImageMediaType | null => {
  if (bytes.length < 12) return null;
  const head = Buffer.from(bytes.buffer, bytes.byteOffset, 12);
  if (head.toString("latin1", 4, 8) === "ftyp" && HEIC_BRANDS.has(head.toString("latin1", 8, 12))) {
    return "image/heic";
  }
  const isBmp = head.toString("latin1", 0, 2) === "BM" && head.readUInt32LE(6) === 0;
  return isBmp ? "image/bmp" : null;
};

export const unreadablePictureReason = (type: ConvertibleImageMediaType): string =>
  `this computer can't open ${type === "image/heic" ? "HEIC" : "BMP"} pictures, or the file is damaged`;

/**
 * Bounded trailing windows for terminator scans (see `tailContainsMarker`).
 * The distinctive multi-byte markers (PNG's IEND+CRC, JPEG's EOI) tolerate a
 * wider window without false-accepting a truncated stream; GIF's single-byte
 * trailer needs a tight window so a cut-off LZW stream (whose bytes can be
 * anything, incl. 0x3B) doesn't read as complete.
 */
const MULTIBYTE_TERMINATOR_SCAN_WINDOW = 256;
const GIF_TERMINATOR_SCAN_WINDOW = 8;

/**
 * Scan the trailing `window` bytes for `marker`, matching it anywhere in that
 * window rather than requiring it to be the exact final bytes. Real, valid
 * images frequently carry a little data after their terminator (exporter
 * metadata after a PNG's IEND, padding or an appended thumbnail after a JPEG's
 * EOI); demanding an exact tail match false-rejects them and drops a good
 * image to a "[Image omitted]" note. The window stays bounded and we only scan
 * the tail — a genuinely truncated stream (no terminator present near the end)
 * is still rejected, so truncation detection isn't weakened.
 */
const tailContainsMarker = (
  bytes: Uint8Array,
  marker: readonly number[],
  window: number,
): boolean => {
  if (marker.length === 0 || bytes.length < marker.length) return false;
  const lastStart = bytes.length - marker.length;
  const earliestStart = Math.max(0, bytes.length - window);
  for (let i = lastStart; i >= earliestStart; i--) {
    let matched = true;
    for (let j = 0; j < marker.length; j++) {
      if (bytes[i + j] !== marker[j]) {
        matched = false;
        break;
      }
    }
    if (matched) return true;
  }
  return false;
};

export const isCompleteImage = (
  bytes: Uint8Array,
  mediaType: SupportedImageMediaType,
): boolean => {
  switch (mediaType) {
    case "image/png": {
      // A complete PNG ends with the IEND chunk: "IEND" + its fixed CRC
      // (0xAE426082). The chunk carries no data, so the CRC is constant.
      if (bytes.length < 12) return false;
      return tailContainsMarker(
        bytes,
        [0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82],
        MULTIBYTE_TERMINATOR_SCAN_WINDOW,
      );
    }
    case "image/jpeg": {
      // Complete JPEGs end with the EOI marker 0xFFD9.
      if (bytes.length < 4) return false;
      return tailContainsMarker(bytes, [0xff, 0xd9], MULTIBYTE_TERMINATOR_SCAN_WINDOW);
    }
    case "image/gif": {
      // Complete GIFs end with the trailer byte 0x3B.
      if (bytes.length < 6) return false;
      return tailContainsMarker(bytes, [0x3b], GIF_TERMINATOR_SCAN_WINDOW);
    }
    case "image/webp": {
      // The RIFF header declares the payload size in bytes 4..8 (LE);
      // the file is complete when it contains that many bytes after the
      // 8-byte RIFF/size preamble. Read as unsigned (`>>> 0`) so a
      // declared size with bit 31 set (>= 2GiB) doesn't come out negative
      // from the signed `<< 24` and wrongly pass the length check.
      if (bytes.length < 12) return false;
      const declared =
        (bytes[4] | (bytes[5] << 8) | (bytes[6] << 16) | (bytes[7] << 24)) >>> 0;
      return bytes.length >= declared + 8;
    }
  }
};

const stripDataUrlPrefix = (data: string): string => {
  if (data.length < 6) return data;
  const c0 = data.charCodeAt(0);
  if (c0 !== 0x64 && c0 !== 0x44) return data; // 'd' | 'D'
  const comma = data.indexOf(",");
  if (comma < 5 || comma > MAX_DATA_URL_HEADER_LEN) return data;
  const match = DATA_URL_PREFIX_RE.exec(data.slice(0, comma + 1));
  return match ? data.slice(match[0].length) : data;
};

const trimIfNeeded = (value: string): string => {
  if (value.length === 0) return value;
  const first = value.charCodeAt(0);
  const last = value.charCodeAt(value.length - 1);
  if (first > 0x20 && last > 0x20) return value;
  return value.trim();
};

const decodeBase64 = (trimmed: string): Uint8Array | null => {
  if (trimmed.length === 0) return null;
  try {
    const buf = Buffer.from(trimmed, "base64");
    if (buf.length === 0) return null;
    return buf;
  } catch {
    return null;
  }
};

const CLEAN_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

const fastValidateCleanBase64Image = (
  clean: string,
): SupportedImageMediaType | null => {
  const len = clean.length;
  if (len < 16 || (len & 3) !== 0) return null;
  if (!CLEAN_BASE64_RE.test(clean)) return null;
  const head = Buffer.from(clean.slice(0, 16), "base64");
  const detected = detectImageMediaType(head);
  if (!detected || detected === "image/webp") return null;
  const tailStart = Math.max(0, (len - 352) & ~3);
  const tail = Buffer.from(clean.slice(tailStart), "base64");
  return isCompleteImage(tail, detected) ? detected : null;
};

export interface SanitizedImagePayload {
  mediaType: SupportedImageMediaType;
  data: string;
}

export const sanitizeInlineImagePayload = (
  data: string,
  declaredMimeType: string | undefined,
): SanitizedImagePayload | null => {
  if (typeof data !== "string") return null;
  const clean = trimIfNeeded(stripDataUrlPrefix(data));
  if (clean.length === 0 || clean.length > MAX_IMAGE_BASE64_BYTES) return null;

  const fastMediaType = fastValidateCleanBase64Image(clean);
  if (fastMediaType) {
    return { mediaType: fastMediaType, data: clean };
  }

  const bytes = decodeBase64(clean);
  if (!bytes) return null;

  const detected = detectImageMediaType(bytes);
  const declared = declaredMimeType?.split(";")[0]?.trim().toLowerCase();
  const mediaType =
    detected ??
    (declared && SUPPORTED_MEDIA_TYPES.includes(declared as SupportedImageMediaType)
      ? (declared as SupportedImageMediaType)
      : null);

  if (!mediaType) return null;
  if (!detected) return null;

  if (!isCompleteImage(bytes, mediaType)) return null;

  return { mediaType, data: clean };
};

export const UNPROCESSABLE_IMAGE_NOTE =
  "[Image omitted: it could not be decoded as a valid image and was skipped.]";

const processableCache = new WeakMap<
  ImageContent,
  { data: string; mimeType: string | undefined; result: TextContent | ImageContent }
>();

const processable = (
  block: TextContent | ImageContent,
): TextContent | ImageContent => {
  if (block.type !== "image") return block;
  if (isImageRef(block.data) || "releasedLength" in block) return block;
  const cached = processableCache.get(block);
  if (cached && cached.data === block.data && cached.mimeType === block.mimeType) {
    return cached.result;
  }
  const sanitized = sanitizeInlineImagePayload(block.data, block.mimeType);
  const result: TextContent | ImageContent = !sanitized
    ? { type: "text", text: UNPROCESSABLE_IMAGE_NOTE }
    : sanitized.data === block.data && sanitized.mediaType === block.mimeType
      ? block
      : { ...block, data: sanitized.data, mimeType: sanitized.mediaType };
  processableCache.set(block, {
    data: block.data,
    mimeType: block.mimeType,
    result,
  });
  return result;
};

/**
 * A provider decodes images server-side and fails the whole request for one
 * it can't (Anthropic: `400 "Could not process image"`), and the block stays
 * in history, so every image is checked again right before it is sent.
 */
export const withProcessableImages = <M extends Message>(
  messages: readonly M[],
): readonly M[] => {
  let changed = false;
  const next = messages.map((message) => {
    if (message.role === "assistant" || typeof message.content === "string") {
      return message;
    }
    const content = (message.content as (TextContent | ImageContent)[]).map(
      processable,
    );
    if (content.every((block, index) => block === message.content[index])) {
      return message;
    }
    changed = true;
    return { ...message, content } as M;
  });
  return changed ? next : messages;
};
