type Size = { width: number; height: number };

const textDecoder = new TextDecoder();
const SVG_TAG_RE = /<svg\b[^>]*>/iu;
const SVG_WIDTH_RE = /\swidth\s*=\s*["']([^"']+)["']/iu;
const SVG_HEIGHT_RE = /\sheight\s*=\s*["']([^"']+)["']/iu;
const SVG_VIEWBOX_RE = /\sviewBox\s*=\s*["']([^"']+)["']/iu;
const SVG_PX_RE = /^\s*[\d.]+\s*(px)?\s*$/iu;

export const pngSize = (b: Uint8Array): Size | null =>
  b.length > 24 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47
    ? { width: new DataView(b.buffer, b.byteOffset).getUint32(16), height: new DataView(b.buffer, b.byteOffset).getUint32(20) }
    : null;

const isStandaloneJpegMarker = (marker: number): boolean =>
  marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9);

export const jpegSize = (b: Uint8Array): Size | null => {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  let i = 2;
  while (i + 1 < b.length) {
    if (b[i] !== 0xff) { i++; continue; }
    while (i + 1 < b.length && b[i + 1] === 0xff) i++;
    if (i + 1 >= b.length) break;
    const marker = b[i + 1]!;
    if (marker === 0xda || marker === 0xd9) return null;
    if (isStandaloneJpegMarker(marker)) { i += 2; continue; }
    if (i + 3 >= b.length) break;
    const len = (b[i + 2]! << 8) | b[i + 3]!;
    if (len < 2) return null;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (i + 8 >= b.length) return null;
      return { height: (b[i + 5]! << 8) | b[i + 6]!, width: (b[i + 7]! << 8) | b[i + 8]! };
    }
    i += 2 + len;
  }
  return null;
};

export const encodedImageSize = (bytes: Uint8Array): Size | null => pngSize(bytes) ?? jpegSize(bytes);

/** Whether a JPEG's EXIF orientation (5–8) turns it on its side, as decoders that apply it draw it. */
function jpegTurned(b: Uint8Array): boolean {
  let i = 2;
  while (i + 3 < b.length && b[i] === 0xff) {
    while (i + 1 < b.length && b[i + 1] === 0xff) i++;
    if (i + 1 >= b.length) return false;
    const marker = b[i + 1]!;
    if (marker === 0xda || marker === 0xd9) return false;
    if (isStandaloneJpegMarker(marker)) { i += 2; continue; }
    if (i + 3 >= b.length) return false;
    const len = (b[i + 2]! << 8) | b[i + 3]!;
    if (len < 2) return false;
    if (
      marker === 0xe1 &&
      len > 16 &&
      i + 10 <= b.length &&
      b[i + 4] === 0x45 &&
      b[i + 5] === 0x78 &&
      b[i + 6] === 0x69 &&
      b[i + 7] === 0x66
    ) {
      const tiff = i + 10;
      const view = new DataView(b.buffer, b.byteOffset);
      if (tiff + 8 > b.length) return false;
      const little = b[tiff] === 0x49;
      const u16 = (at: number) => (at + 2 <= b.length ? view.getUint16(at, little) : 0);
      const ifd = tiff + view.getUint32(tiff + 4, little);
      const count = u16(ifd);
      for (let e = 0; e < count; e++) {
        const at = ifd + 2 + e * 12;
        if (at + 12 > b.length) break;
        if (u16(at) === 0x0112) {
          const orientation = u16(at + 8);
          return orientation >= 5 && orientation <= 8;
        }
      }
      return false;
    }
    i += 2 + len;
  }
  return false;
}

const gifSize = (b: Uint8Array): Size | null =>
  b.length >= 10 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 ? { width: b[6]! | (b[7]! << 8), height: b[8]! | (b[9]! << 8) } : null;

function webpSize(b: Uint8Array): Size | null {
  if (
    b.length < 30 ||
    b[0] !== 0x52 || b[1] !== 0x49 || b[2] !== 0x46 || b[3] !== 0x46 ||
    b[8] !== 0x57 || b[9] !== 0x45 || b[10] !== 0x42 || b[11] !== 0x50
  ) {
    return null;
  }
  if (b[12] === 0x56 && b[13] === 0x50 && b[14] === 0x38) {
    const fourth = b[15];
    if (fourth === 0x58) {
      return { width: 1 + (b[24]! | (b[25]! << 8) | (b[26]! << 16)), height: 1 + (b[27]! | (b[28]! << 8) | (b[29]! << 16)) };
    }
    if (fourth === 0x4c) {
      const bits = b[21]! | (b[22]! << 8) | (b[23]! << 16) | (b[24]! << 24);
      return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >>> 14) & 0x3fff) };
    }
    if (fourth === 0x20) {
      return { width: (b[26]! | (b[27]! << 8)) & 0x3fff, height: (b[28]! | (b[29]! << 8)) & 0x3fff };
    }
  }
  return null;
}

/** An SVG's own size: its `width` and `height` in px, else its viewBox. */
function svgSize(b: Uint8Array): Size | null {
  const head = textDecoder.decode(b.subarray(0, 4096));
  const tag = SVG_TAG_RE.exec(head)?.[0];
  if (!tag) return null;
  const px = (v: string | undefined) => (v && SVG_PX_RE.test(v) ? Number.parseFloat(v) : undefined);
  const w = px(SVG_WIDTH_RE.exec(tag)?.[1]);
  const h = px(SVG_HEIGHT_RE.exec(tag)?.[1]);
  if (w && h) return { width: w, height: h };
  const box = SVG_VIEWBOX_RE.exec(tag)?.[1]?.trim().split(/[\s,]+/u).map(Number);
  if (box?.length === 4 && box[2]! > 0 && box[3]! > 0) return w ? { width: w, height: (w * box[3]!) / box[2]! } : h ? { width: (h * box[2]!) / box[3]!, height: h } : { width: box[2]!, height: box[3]! };
  return null;
}

/** The size an image's bytes draw at, read from their header alone: PNG, JPEG (upright, by its EXIF orientation), GIF, WebP and SVG. */
export function naturalImageSize(b: Uint8Array): Size | null {
  const jpeg = jpegSize(b);
  if (jpeg) return jpegTurned(b) ? { width: jpeg.height, height: jpeg.width } : jpeg;
  const size = pngSize(b) ?? gifSize(b) ?? webpSize(b) ?? svgSize(b);
  return size && size.width > 0 && size.height > 0 ? size : null;
}
