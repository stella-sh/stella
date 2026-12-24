import os from "node:os";
import { crc32 } from "node:zlib";
import {
  applyExifOrientation,
  getExifOrientation,
} from "@stella/node-shared/shared/exif-orientation.js";
import { getHeicOrientation } from "./heic-orientation.js";
import { detectConvertibleImageType, detectImageMediaType } from "./image-payload.js";
import { loadPhoton, type PhotonImageType } from "./photon.js";
import { encodePngBounded } from "./png-encode.js";

export interface OpenPicture {
  readonly encodedWidth: number;
  readonly encodedHeight: number;
  readonly width: number;
  readonly height: number;
  assertDecodes(): Promise<void>;
  jpeg(width: number, height: number, quality: number): Promise<Uint8Array>;
  png(width: number, height: number, maxBytes: number): Promise<Uint8Array | null>;
  close(): void;
}

const ICC_MARKER = Buffer.from("ICC_PROFILE\0");

type JpegFrame = { width: number; height: number; components: { across: number; down: number }[] };

const expectedRestarts = (frame: JpegFrame, interval: number): number => {
  const single = frame.components.length === 1;
  const across = single ? 1 : Math.max(...frame.components.map((part) => part.across));
  const down = single ? 1 : Math.max(...frame.components.map((part) => part.down));
  const units = Math.ceil(frame.width / (8 * across)) * Math.ceil(frame.height / (8 * down));
  return Math.ceil(units / interval) - 1;
};

const jpegSuitsBunImage = (bytes: Buffer): boolean => {
  let frame: JpegFrame | null = null;
  let hasProfile = false;
  let restartInterval = 0;
  let offset = 2;
  while (offset + 1 < bytes.length && bytes[offset] === 0xff) {
    const marker = bytes[offset + 1]!;
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    if (marker === 0xd9) return frame !== null && !(frame.components.length === 1 && hasProfile);
    offset += 2;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (offset + 2 > bytes.length) return false;
    const segment = bytes.subarray(offset + 2, offset + bytes.readUInt16BE(offset));
    offset += segment.length + 2;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (segment.length < 6 + 3 * (segment[5] ?? 0)) return false;
      frame = {
        width: segment.readUInt16BE(3),
        height: segment.readUInt16BE(1),
        components: Array.from({ length: segment[5]! }, (_, index) => {
          const sampling = segment[7 + index * 3]!;
          return { across: sampling >> 4, down: sampling & 0x0f };
        }),
      };
    }
    if (marker === 0xdd && segment.length >= 2) restartInterval = segment.readUInt16BE(0);
    if (marker === 0xe2 && segment.subarray(0, ICC_MARKER.length).equals(ICC_MARKER)) hasProfile = true;
    if (marker !== 0xda) continue;
    let restarts = 0;
    for (;;) {
      offset = bytes.indexOf(0xff, offset);
      if (offset === -1) return false;
      const next = bytes[offset + 1];
      const isRestart = next !== undefined && next >= 0xd0 && next <= 0xd7;
      if (isRestart) restarts += 1;
      else if (next !== 0x00) break;
      offset += 2;
    }
    const coversFrame = segment[0] === frame?.components.length;
    if (frame && restartInterval && coversFrame && restarts !== expectedRestarts(frame, restartInterval)) {
      return false;
    }
  }
  return false;
};

const pngSuitsBunImage = (bytes: Buffer): boolean => {
  const isGray = bytes[25] === 0 || bytes[25] === 4;
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const end = offset + 12 + bytes.readUInt32BE(offset);
    if (end > bytes.length) return false;
    const checked = bytes.subarray(offset + 4, end - 4);
    if (crc32(checked) >>> 0 !== bytes.readUInt32BE(end - 4)) return false;
    const type = checked.toString("latin1", 0, 4);
    if (type === "IEND") return true;
    if (type === "iCCP" && isGray) return false;
    offset = end;
  }
  return false;
};

/** Linux has no HEIC decoder, and Windows doesn't document whether its decoder already turns the picture. */
const isMacHeic = (bytes: Buffer): boolean =>
  process.platform === "darwin" && detectConvertibleImageType(bytes) === "image/heic";

/**
 * Bun.Image decodes damaged files that Photon refuses (a cut-off JPEG comes
 * back part grey, a PNG's checksums go unread), and keeps a gray source's
 * colour profile on its RGB output, which colour-managed decoders reject.
 */
const suitsBunImage = (bytes: Buffer): boolean => {
  switch (detectImageMediaType(bytes)) {
    case "image/jpeg":
      return jpegSuitsBunImage(bytes);
    case "image/png":
      return pngSuitsBunImage(bytes);
    case "image/webp":
      return true;
    case "image/gif":
      return false;
    case null:
      return isMacHeic(bytes);
  }
};
const upright = (image: Bun.Image, orientation: number): Bun.Image => {
  switch (orientation) {
    case 2:
      return image.flop();
    case 3:
      return image.rotate(180);
    case 4:
      return image.flip();
    case 5:
      return image.rotate(90).flop();
    case 6:
      return image.rotate(90);
    case 7:
      return image.rotate(270).flop();
    case 8:
      return image.rotate(270);
    default:
      return image;
  }
};

/**
 * Bun.Image holds every pixel (33 MB for a 4K picture) on a pool thread, and each thread keeps what it once needed.
 * A hundred agents looking at once would take every core and gigabytes, so the rest wait. A slot covers one decode,
 * never a whole `use`: a `use` may open another picture.
 */
const DECODES_MAX = Math.max(2, Math.min(4, Math.floor(os.availableParallelism() / 4)));
let decodes = 0;
const waitingToDecode: (() => void)[] = [];

const withDecodeSlot = async <T>(run: () => Promise<T>): Promise<T> => {
  if (decodes < DECODES_MAX) decodes += 1;
  else await new Promise<void>((resolve) => waitingToDecode.push(resolve));
  try {
    return await run();
  } finally {
    // A waiter takes this slot over, so the count only falls when nobody waits.
    const next = waitingToDecode.shift();
    if (next) next();
    else decodes -= 1;
  }
};

const openWithBun = async (input: Uint8Array): Promise<OpenPicture | null> => {
  if (typeof Bun === "undefined" || typeof Bun.Image !== "function") return null;
  const bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (!suitsBunImage(bytes)) return null;
  const decode = () => new Bun.Image(bytes, { autoOrient: false });
  const encoded = await decode().metadata();
  const orientation = isMacHeic(bytes) ? getHeicOrientation(bytes) : getExifOrientation(bytes);
  const turned = orientation >= 5;
  const width = turned ? encoded.height : encoded.width;
  const height = turned ? encoded.width : encoded.height;
  let lossless: { width: number; height: number; bytes: Uint8Array } | null = null;
  const at = (toWidth: number, toHeight: number): Bun.Image => {
    if (lossless?.width === toWidth && lossless.height === toHeight) {
      return new Bun.Image(lossless.bytes);
    }
    const image = upright(decode(), orientation);
    return toWidth === width && toHeight === height
      ? image
      : image.resize(toWidth, toHeight, { fit: "fill" });
  };
  return {
    encodedWidth: encoded.width,
    encodedHeight: encoded.height,
    width,
    height,
    assertDecodes: async () => {
      await withDecodeSlot(() => decode().resize(1, 1, { filter: "nearest" }).png().bytes());
    },
    jpeg: (toWidth, toHeight, quality) =>
      withDecodeSlot(() => at(toWidth, toHeight).jpeg({ quality }).bytes()),
    png: async (toWidth, toHeight, maxBytes) => {
      if (lossless?.width !== toWidth || lossless.height !== toHeight) {
        const encodedPng = await withDecodeSlot(() => at(toWidth, toHeight).png().bytes());
        lossless = { width: toWidth, height: toHeight, bytes: encodedPng };
      }
      return lossless.bytes.byteLength <= maxBytes ? lossless.bytes : null;
    },
    close: () => {
      lossless = null;
    },
  };
};

const openWithPhoton = async (bytes: Uint8Array): Promise<OpenPicture | null> => {
  const photon = await loadPhoton();
  if (!photon) return null;
  const encoded = photon.PhotonImage.new_from_byteslice(bytes);
  const encodedWidth = encoded.get_width();
  const encodedHeight = encoded.get_height();
  let image: PhotonImageType;
  try {
    image = applyExifOrientation(photon, encoded, bytes);
  } catch (error) {
    encoded.free();
    throw error;
  }
  if (image !== encoded) encoded.free();
  const width = image.get_width();
  const height = image.get_height();
  let resized: { width: number; height: number; image: PhotonImageType } | null = null;
  const at = (toWidth: number, toHeight: number): PhotonImageType => {
    if (toWidth === width && toHeight === height) return image;
    if (resized?.width !== toWidth || resized.height !== toHeight) {
      resized?.image.free();
      resized = null;
      resized = {
        width: toWidth,
        height: toHeight,
        image: photon.resize(image, toWidth, toHeight, photon.SamplingFilter.Lanczos3),
      };
    }
    return resized.image;
  };
  return {
    encodedWidth,
    encodedHeight,
    width,
    height,
    assertDecodes: async () => {},
    jpeg: async (toWidth, toHeight, quality) => at(toWidth, toHeight).get_bytes_jpeg(quality),
    png: async (toWidth, toHeight, maxBytes) =>
      encodePngBounded(at(toWidth, toHeight).get_raw_pixels(), toWidth, toHeight, maxBytes),
    close: () => {
      resized?.image.free();
      image.free();
    },
  };
};

/** Runs `use` on the picture, again through Photon when Bun can't open or decode it. Null when neither can. */
export const withOpenPicture = async <T>(
  bytes: Uint8Array,
  use: (picture: OpenPicture) => Promise<T | null>,
): Promise<T | null> => {
  for (const open of [openWithBun, openWithPhoton]) {
    let picture: OpenPicture | null = null;
    try {
      picture = await open(bytes);
      const result = picture && (await use(picture));
      if (result !== null) return result;
    } catch {
      continue;
    } finally {
      picture?.close();
    }
  }
  return null;
};
