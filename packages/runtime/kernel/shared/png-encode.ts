import { crc32 as nativeCrc32, deflateSync } from "node:zlib";

let fallbackCrcTable: Uint32Array | null = null;
const crc32 = (bytes: Uint8Array): number => {
  if (typeof nativeCrc32 === "function") {
    return nativeCrc32(bytes) >>> 0;
  }
  if (!fallbackCrcTable) {
    fallbackCrcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      fallbackCrcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let index = 0; index < bytes.length; index += 1) {
    crc = fallbackCrcTable[(crc ^ bytes[index]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
};

const writeChunk = (
  out: Uint8Array,
  view: DataView,
  offset: number,
  type0: number,
  type1: number,
  type2: number,
  type3: number,
  data: Uint8Array,
): number => {
  const len = data.length;
  view.setUint32(offset, len);
  out[offset + 4] = type0;
  out[offset + 5] = type1;
  out[offset + 6] = type2;
  out[offset + 7] = type3;
  if (len > 0) out.set(data, offset + 8);
  view.setUint32(offset + 8 + len, crc32(out.subarray(offset + 4, offset + 8 + len)));
  return offset + 12 + len;
};

const PNG_OVERHEAD_BYTES = 8 + (12 + 13) + 12 + 12; // signature + IHDR + IDAT wrapper + IEND

const buildFilteredPngBuffer = (
  rgba: Uint8Array,
  width: number,
  height: number,
  opaque: boolean,
): Uint8Array => {
  const channels = opaque ? 3 : 4;
  const stride = width * channels;
  const rowStride = stride + 1;
  const filtered = new Uint8Array(rowStride * height);
  const srcRowStride = width * 4;

  // Use Sub by default and switch to Up only when Up beats Sub by >25%.
  // Keeping filter choice consistent across rows preserves LZ77 back-references
  // (smaller output on UI screenshots) while avoiding 5x per-row filter scans
  // and skipping any intermediate RGB copy buffer.
  const upBuf = new Uint8Array(stride);

  for (let row = 0; row < height; row += 1) {
    const dstStart = row * rowStride;
    const srcStart = row * srcRowStride;
    const prevStart = srcStart - srcRowStride;

    filtered[dstStart] = 1; // Filter 1: Sub
    let subScore = 0;

    if (opaque) {
      const r0 = rgba[srcStart]!;
      const g0 = rgba[srcStart + 1]!;
      const b0 = rgba[srcStart + 2]!;
      filtered[dstStart + 1] = r0;
      filtered[dstStart + 2] = g0;
      filtered[dstStart + 3] = b0;
      subScore +=
        (r0 < 128 ? r0 : 256 - r0) +
        (g0 < 128 ? g0 : 256 - g0) +
        (b0 < 128 ? b0 : 256 - b0);
      for (
        let s = srcStart + 4, d = dstStart + 4, end = srcStart + srcRowStride;
        s < end;
        s += 4, d += 3
      ) {
        const dr = (rgba[s]! - rgba[s - 4]!) & 0xff;
        const dg = (rgba[s + 1]! - rgba[s - 3]!) & 0xff;
        const db = (rgba[s + 2]! - rgba[s - 2]!) & 0xff;
        filtered[d] = dr;
        filtered[d + 1] = dg;
        filtered[d + 2] = db;
        subScore +=
          (dr < 128 ? dr : 256 - dr) +
          (dg < 128 ? dg : 256 - dg) +
          (db < 128 ? db : 256 - db);
      }

      if (row > 0 && subScore > 0) {
        const upThreshold = (subScore * 3) >>> 2;
        let upScore = 0;
        let beatSub = true;
        for (
          let s = srcStart, p = prevStart, d = 0, end = srcStart + srcRowStride;
          s < end;
          s += 4, p += 4, d += 3
        ) {
          const dr = (rgba[s]! - rgba[p]!) & 0xff;
          const dg = (rgba[s + 1]! - rgba[p + 1]!) & 0xff;
          const db = (rgba[s + 2]! - rgba[p + 2]!) & 0xff;
          upBuf[d] = dr;
          upBuf[d + 1] = dg;
          upBuf[d + 2] = db;
          upScore +=
            (dr < 128 ? dr : 256 - dr) +
            (dg < 128 ? dg : 256 - dg) +
            (db < 128 ? db : 256 - db);
          if (upScore >= upThreshold) {
            beatSub = false;
            break;
          }
        }
        if (beatSub) {
          filtered[dstStart] = 2; // Filter 2: Up
          filtered.set(upBuf, dstStart + 1);
        }
      }
    } else {
      for (let c = 0; c < 4; c += 1) {
        const v = rgba[srcStart + c]!;
        filtered[dstStart + 1 + c] = v;
        subScore += v < 128 ? v : 256 - v;
      }
      for (let i = 4; i < stride; i += 1) {
        const residual = (rgba[srcStart + i]! - rgba[srcStart + i - 4]!) & 0xff;
        filtered[dstStart + 1 + i] = residual;
        subScore += residual < 128 ? residual : 256 - residual;
      }

      if (row > 0 && subScore > 0) {
        const upThreshold = (subScore * 3) >>> 2;
        let upScore = 0;
        let beatSub = true;
        for (let i = 0; i < stride; i += 1) {
          const residual = (rgba[srcStart + i]! - rgba[prevStart + i]!) & 0xff;
          upBuf[i] = residual;
          upScore += residual < 128 ? residual : 256 - residual;
          if (upScore >= upThreshold) {
            beatSub = false;
            break;
          }
        }
        if (beatSub) {
          filtered[dstStart] = 2; // Filter 2: Up
          filtered.set(upBuf, dstStart + 1);
        }
      }
    }
  }

  return filtered;
};

const assemblePng = (
  width: number,
  height: number,
  opaque: boolean,
  compressed: Uint8Array,
): Uint8Array => {
  const header = new Uint8Array(13);
  const headerView = new DataView(header.buffer);
  headerView.setUint32(0, width);
  headerView.setUint32(4, height);
  header[8] = 8;
  header[9] = opaque ? 2 : 6;

  const out = new Uint8Array(PNG_OVERHEAD_BYTES + compressed.byteLength);
  out[0] = 0x89;
  out[1] = 0x50;
  out[2] = 0x4e;
  out[3] = 0x47;
  out[4] = 0x0d;
  out[5] = 0x0a;
  out[6] = 0x1a;
  out[7] = 0x0a;
  const outView = new DataView(out.buffer);
  let at = 8;
  at = writeChunk(out, outView, at, 0x49, 0x48, 0x44, 0x52, header); // IHDR
  at = writeChunk(out, outView, at, 0x49, 0x44, 0x41, 0x54, compressed); // IDAT
  writeChunk(out, outView, at, 0x49, 0x45, 0x4e, 0x44, new Uint8Array(0)); // IEND
  return out;
};

const isOpaqueRgba = (rgba: Uint8Array, pixelBytes: number): boolean => {
  for (let index = 3; index < pixelBytes; index += 4) {
    if (rgba[index] !== 255) return false;
  }
  return true;
};

export const encodePng = (rgba: Uint8Array, width: number, height: number): Uint8Array => {
  const opaque = isOpaqueRgba(rgba, width * height * 4);
  const filtered = buildFilteredPngBuffer(rgba, width, height, opaque);
  const compressed = deflateSync(filtered, { level: 6 });
  return assemblePng(width, height, opaque, compressed);
};

/**
 * Encodes a lossless PNG, aborting zlib compression early and returning null
 * if the resulting PNG would exceed `maxBytes`.
 */
export const encodePngBounded = (
  rgba: Uint8Array,
  width: number,
  height: number,
  maxBytes: number,
): Uint8Array | null => {
  const maxIdatBytes = maxBytes - PNG_OVERHEAD_BYTES;
  if (maxIdatBytes <= 0) return null;
  const opaque = isOpaqueRgba(rgba, width * height * 4);
  const filtered = buildFilteredPngBuffer(rgba, width, height, opaque);
  let compressed: Buffer;
  try {
    compressed = deflateSync(filtered, { level: 6, maxOutputLength: maxIdatBytes });
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ERR_BUFFER_TOO_LARGE") {
      return null;
    }
    throw error;
  }
  if (PNG_OVERHEAD_BYTES + compressed.byteLength > maxBytes) {
    return null;
  }
  return assemblePng(width, height, opaque, compressed);
};
