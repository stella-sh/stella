const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const ALPHA_EDGE = 24;
const MARGIN = 0.04;

export type Rgba = { width: number; height: number; pixels: Uint8Array };

const readU32 = (bytes: Uint8Array, at: number): number =>
  ((bytes[at]! << 24) | (bytes[at + 1]! << 16) | (bytes[at + 2]! << 8) | bytes[at + 3]!) >>> 0;

const pipe = async (bytes: Uint8Array, stream: CompressionStream | DecompressionStream): Promise<Uint8Array> =>
  new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());

const paeth = (a: number, b: number, c: number): number => {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
};

/** An 8-bit, non-interlaced RGB or RGBA PNG as RGBA pixels; null for any other kind. */
export const decodePng = async (bytes: Uint8Array): Promise<Rgba | null> => {
  if (bytes.length < 33 || PNG_SIGNATURE.some((value, index) => bytes[index] !== value)) return null;
  let at = 8;
  let width = 0;
  let height = 0;
  let channels = 0;
  const data: Uint8Array[] = [];
  while (at + 8 <= bytes.length) {
    const length = readU32(bytes, at);
    const type = String.fromCharCode(bytes[at + 4]!, bytes[at + 5]!, bytes[at + 6]!, bytes[at + 7]!);
    const body = bytes.subarray(at + 8, at + 8 + length);
    if (type === "IHDR") {
      width = readU32(body, 0);
      height = readU32(body, 4);
      const depth = body[8];
      const color = body[9];
      if (depth !== 8 || body[12] !== 0 || (color !== 6 && color !== 2)) return null;
      channels = color === 6 ? 4 : 3;
    } else if (type === "IDAT") {
      data.push(body);
    } else if (type === "IEND") {
      break;
    }
    at += 12 + length;
  }
  if (!width || !height || !channels || width * height > 4096 * 4096) return null;
  const joined = new Uint8Array(data.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of data) {
    joined.set(part, offset);
    offset += part.length;
  }
  const raw = await pipe(joined, new DecompressionStream("deflate"));
  const stride = width * channels;
  if (raw.length < height * (stride + 1)) return null;
  const rows = new Uint8Array(height * stride);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)]!;
    const source = y * (stride + 1) + 1;
    const row = y * stride;
    const prior = row - stride;
    for (let x = 0; x < stride; x += 1) {
      const value = raw[source + x]!;
      const left = x >= channels ? rows[row + x - channels]! : 0;
      const up = y > 0 ? rows[prior + x]! : 0;
      const upLeft = y > 0 && x >= channels ? rows[prior + x - channels]! : 0;
      const predicted =
        filter === 1 ? left : filter === 2 ? up : filter === 3 ? (left + up) >> 1 : filter === 4 ? paeth(left, up, upLeft) : 0;
      rows[row + x] = (value + predicted) & 0xff;
    }
  }
  if (channels === 4) return { width, height, pixels: rows };
  const pixels = new Uint8Array(width * height * 4);
  for (let i = 0, j = 0; i < rows.length; i += 3, j += 4) {
    pixels[j] = rows[i]!;
    pixels[j + 1] = rows[i + 1]!;
    pixels[j + 2] = rows[i + 2]!;
    pixels[j + 3] = 255;
  }
  return { width, height, pixels };
};

/** Whether the picture really has a transparent surround (some of its edge is see-through). */
export const hasTransparentEdge = (image: Rgba): boolean => {
  const { width, height, pixels } = image;
  let clear = 0;
  let total = 0;
  for (let x = 0; x < width; x += 4) {
    for (const y of [0, height - 1]) {
      total += 1;
      if (pixels[(y * width + x) * 4 + 3]! < ALPHA_EDGE) clear += 1;
    }
  }
  return clear / Math.max(1, total) > 0.5;
};

/** The smallest box holding every pixel more than faintly visible. */
const visibleBox = (image: Rgba): { left: number; top: number; right: number; bottom: number } | null => {
  const { width, height, pixels } = image;
  let left = width;
  let top = height;
  let right = -1;
  let bottom = -1;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (pixels[(y * width + x) * 4 + 3]! <= ALPHA_EDGE) continue;
      if (x < left) left = x;
      if (x > right) right = x;
      if (y < top) top = y;
      if (y > bottom) bottom = y;
    }
  }
  return right < 0 ? null : { left, top, right: right + 1, bottom: bottom + 1 };
};

/**
 * The subject cropped to what is visible, centered on a square transparent canvas with a thin margin, and
 * scaled to `edge` by area averaging in premultiplied alpha (so edges stay clean against any background).
 */
export const fitEmote = (image: Rgba, edge: number): Rgba => {
  const box = visibleBox(image) ?? { left: 0, top: 0, right: image.width, bottom: image.height };
  const side = Math.max(box.right - box.left, box.bottom - box.top) * (1 + MARGIN * 2);
  const originX = (box.left + box.right) / 2 - side / 2;
  const originY = (box.top + box.bottom) / 2 - side / 2;
  const scale = side / edge;
  const out = new Uint8Array(edge * edge * 4);
  const sums = new Float64Array(4);
  for (let oy = 0; oy < edge; oy += 1) {
    const y0 = originY + oy * scale;
    const y1 = y0 + scale;
    for (let ox = 0; ox < edge; ox += 1) {
      const x0 = originX + ox * scale;
      const x1 = x0 + scale;
      sums.fill(0);
      let area = 0;
      for (let sy = Math.floor(y0); sy < Math.ceil(y1); sy += 1) {
        const wy = Math.min(y1, sy + 1) - Math.max(y0, sy);
        if (wy <= 0) continue;
        for (let sx = Math.floor(x0); sx < Math.ceil(x1); sx += 1) {
          const wx = Math.min(x1, sx + 1) - Math.max(x0, sx);
          if (wx <= 0) continue;
          const w = wx * wy;
          area += w;
          if (sx < 0 || sy < 0 || sx >= image.width || sy >= image.height) continue;
          const at = (sy * image.width + sx) * 4;
          const alpha = image.pixels[at + 3]! / 255;
          sums[0]! += image.pixels[at]! * alpha * w;
          sums[1]! += image.pixels[at + 1]! * alpha * w;
          sums[2]! += image.pixels[at + 2]! * alpha * w;
          sums[3]! += alpha * w;
        }
      }
      const at = (oy * edge + ox) * 4;
      const alpha = area > 0 ? sums[3]! / area : 0;
      if (alpha <= 0) continue;
      out[at] = Math.min(255, Math.round(sums[0]! / sums[3]!));
      out[at + 1] = Math.min(255, Math.round(sums[1]! / sums[3]!));
      out[at + 2] = Math.min(255, Math.round(sums[2]! / sums[3]!));
      out[at + 3] = Math.min(255, Math.round(alpha * 255));
    }
  }
  return { width: edge, height: edge, pixels: out };
};

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

const crc32 = (parts: Uint8Array[]): number => {
  let c = 0xffffffff;
  for (const part of parts) for (let i = 0; i < part.length; i += 1) c = CRC_TABLE[(c ^ part[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

const chunk = (type: string, body: Uint8Array): Uint8Array => {
  const out = new Uint8Array(12 + body.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, body.length);
  const name = new TextEncoder().encode(type);
  out.set(name, 4);
  out.set(body, 8);
  view.setUint32(8 + body.length, crc32([name, body]));
  return out;
};

/** RGBA pixels as a PNG (each row "sub" filtered, which suits flat-coloured art). */
export const encodePng = async (image: Rgba): Promise<Uint8Array> => {
  const { width, height, pixels } = image;
  const stride = width * 4;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y += 1) {
    const row = y * (stride + 1);
    raw[row] = 1;
    for (let x = 0; x < stride; x += 1) {
      const value = pixels[y * stride + x]!;
      raw[row + 1 + x] = (value - (x >= 4 ? pixels[y * stride + x - 4]! : 0)) & 0xff;
    }
  }
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  header.set([8, 6, 0, 0, 0], 8);
  const parts = [new Uint8Array(PNG_SIGNATURE), chunk("IHDR", header), chunk("IDAT", await pipe(raw, new CompressionStream("deflate"))), chunk("IEND", new Uint8Array(0))];
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};