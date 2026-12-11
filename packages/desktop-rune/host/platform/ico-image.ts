// Windows .ico files read without photon: the entry photon's decoder (image-rs) picks, as PNG
// bytes, decoded the way it decodes it. Its RGBA PNG entries pass through; 32-bit BMP entries
// become PNG through node:zlib, with the AND mask applied as image-rs applies it. Anything this
// isn't sure of (palette, 24-bit or bitfield entries, a colour table, all-zero alpha, sizes that
// disagree, truncated data) returns null and the caller decodes with photon, which then picks the
// same entry. The tray reads the app's .ico at every Windows start: this keeps photon's
// WebAssembly (compiled and run without a JIT in Stella's one executable) off the boot path.

import { crc32, deflateSync } from "node:zlib";

type Size = { width: number; height: number };
type Entry = { width: number; height: number; bitCount: number; offset: number; length: number };

const isIco = (b: Uint8Array): boolean => b.length >= 22 && b[0] === 0 && b[1] === 0 && b[2] === 1 && b[3] === 0;

/** The entry image-rs's `best_entry` picks: the highest bit count, then the largest area; of equals, the last. */
const bestEntry = (b: Uint8Array): Entry | null => {
  if (!isIco(b)) return null;
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const count = view.getUint16(4, true);
  if (count === 0 || 6 + 16 * count > b.length) return null;
  const entries: Entry[] = [];
  for (let i = 0; i < count; i++) {
    const at = 6 + 16 * i;
    entries.push({
      width: b[at] || 256,
      height: b[at + 1] || 256,
      bitCount: view.getUint16(at + 6, true),
      length: view.getUint32(at + 8, true),
      offset: view.getUint32(at + 12, true),
    });
  }
  let best = entries.pop()!;
  for (const entry of entries) {
    if (entry.bitCount > best.bitCount || (entry.bitCount === best.bitCount && entry.width * entry.height > best.width * best.height)) best = entry;
  }
  return best.offset + best.length <= b.length && best.length >= 8 ? best : null;
};

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const startsLikePng = (b: Uint8Array): boolean => b.length >= 8 && PNG_SIGNATURE.every((byte, i) => b[i] === byte);

/**
 * A whole 8-bit RGBA PNG (the only kind image-rs accepts in an .ico): signature, IHDR first, chunks
 * that fit, IEND last. Its size, or null.
 */
const rgbaPngSize = (b: Uint8Array): Size | null => {
  if (!startsLikePng(b) || b.length < 8 + 25 + 12) return null;
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const type = (at: number) => String.fromCharCode(b[at + 4]!, b[at + 5]!, b[at + 6]!, b[at + 7]!);
  if (view.getUint32(8) !== 13 || type(8) !== "IHDR" || b[24] !== 8 || b[25] !== 6) return null;
  let at = 8;
  for (;;) {
    if (at + 12 > b.length) return null;
    const next = at + 12 + view.getUint32(at);
    if (next > b.length) return null;
    if (type(at) === "IEND") break;
    at = next;
  }
  return { width: view.getUint32(16), height: view.getUint32(20) };
};

/** Whether a decoded image's size is the entry's (image-rs refuses an entry whose sizes disagree). */
const matchesEntry = (entry: Entry, size: Size): boolean => entry.width === Math.min(size.width, 256) && entry.height === Math.min(size.height, 256) && size.width > 0 && size.height > 0;

export const icoSize = (b: Uint8Array): Size | null => {
  const entry = bestEntry(b);
  if (!entry) return null;
  const data = b.subarray(entry.offset, entry.offset + entry.length);
  if (startsLikePng(data)) {
    const size = rgbaPngSize(data);
    return size && matchesEntry(entry, size) ? size : null;
  }
  return { width: entry.width, height: entry.height };
};

const chunk = (type: string, data: Uint8Array): Buffer => {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "latin1");
  out.set(data, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)) >>> 0, 8 + data.length);
  return out;
};

export const encodePngRgba = (pixels: Uint8Array, width: number, height: number): Buffer => {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) raw.set(pixels.subarray(y * stride, y * stride + stride), y * (stride + 1) + 1);
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from(PNG_SIGNATURE),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", new Uint8Array(0)),
  ]);
};

const dib32ToRgba = (entry: Entry, d: Uint8Array): { pixels: Uint8Array; width: number; height: number } | null => {
  if (d.length < 40) return null;
  const view = new DataView(d.buffer, d.byteOffset, d.byteLength);
  const headerSize = view.getUint32(0, true);
  const width = view.getInt32(4, true);
  const fullHeight = view.getInt32(8, true);
  const bitCount = view.getUint16(14, true);
  const compression = view.getUint32(16, true);
  const colorsUsed = view.getUint32(32, true);
  // Icon bitmaps are bottom-up with the AND mask counted in their height.
  if (headerSize < 40 || headerSize > d.length || bitCount !== 32 || compression !== 0 || colorsUsed !== 0) return null;
  if (width <= 0 || fullHeight <= 0 || fullHeight % 2 !== 0) return null;
  const height = fullHeight / 2;
  if (!matchesEntry(entry, { width, height })) return null;
  const stride = width * 4;
  const maskStride = Math.ceil(width / 32) * 4;
  const start = headerSize;
  const imageEnd = start + stride * height;
  const withMask = imageEnd + maskStride * height <= d.length;
  if (!withMask && imageEnd !== d.length) return null;
  const pixels = new Uint8Array(stride * height);
  let anyAlpha = false;
  for (let y = 0; y < height; y++) {
    const from = start + (height - 1 - y) * stride;
    const to = y * stride;
    for (let x = 0; x < stride; x += 4) {
      pixels[to + x] = d[from + x + 2]!;
      pixels[to + x + 1] = d[from + x + 1]!;
      pixels[to + x + 2] = d[from + x]!;
      const alpha = d[from + x + 3]!;
      pixels[to + x + 3] = alpha;
      if (alpha !== 0) anyAlpha = true;
    }
  }
  if (!anyAlpha) return null;
  if (withMask) {
    for (let y = 0; y < height; y++) {
      const row = imageEnd + (height - 1 - y) * maskStride;
      for (let x = 0; x < width; x++) {
        if ((d[row + (x >> 3)]! >> (7 - (x & 7))) & 1) pixels[y * stride + x * 4 + 3] = 0;
      }
    }
  }
  return { pixels, width, height };
};

export const icoToPng = (b: Uint8Array): Buffer | null => {
  const entry = bestEntry(b);
  if (!entry) return null;
  const data = b.subarray(entry.offset, entry.offset + entry.length);
  if (startsLikePng(data)) {
    const size = rgbaPngSize(data);
    return size && matchesEntry(entry, size) ? Buffer.from(data) : null;
  }
  const rgba = dib32ToRgba(entry, data);
  return rgba ? encodePngRgba(rgba.pixels, rgba.width, rgba.height) : null;
};