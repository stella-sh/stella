import {
  planGradientFrame,
  renderGradientPixels,
  type GradientFrameInput,
} from "./gradient";

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array, start: number, end: number): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++)
    c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const ADLER_MOD = 65521;
const ADLER_NMAX = 5552;

function writeU32(out: Uint8Array, offset: number, value: number): void {
  out[offset] = (value >>> 24) & 0xff;
  out[offset + 1] = (value >>> 16) & 0xff;
  out[offset + 2] = (value >>> 8) & 0xff;
  out[offset + 3] = value & 0xff;
}

export function encodePng(
  pixels: Uint8ClampedArray,
  w: number,
  h: number,
): Uint8Array {
  const rowBytes = w * 3 + 1;
  const rawLen = rowBytes * h;
  const MAX_BLOCK = 65535;
  const blocks = Math.max(1, Math.ceil(rawLen / MAX_BLOCK));
  const idatDataLen = 2 + rawLen + blocks * 5 + 4;
  // 8 (sig) + 25 (IHDR) + (12 + idatDataLen) (IDAT) + 12 (IEND)
  const png = new Uint8Array(8 + 25 + 12 + idatDataLen + 12);

  // PNG signature
  png[0] = 137;
  png[1] = 80;
  png[2] = 78;
  png[3] = 71;
  png[4] = 13;
  png[5] = 10;
  png[6] = 26;
  png[7] = 10;

  // IHDR chunk (offset 8..32)
  writeU32(png, 8, 13);
  png[12] = 73; // 'I'
  png[13] = 72; // 'H'
  png[14] = 68; // 'D'
  png[15] = 82; // 'R'
  writeU32(png, 16, w);
  writeU32(png, 20, h);
  png[24] = 8; // bit depth
  png[25] = 2; // color type: truecolor
  png[26] = 0; // compression
  png[27] = 0; // filter
  png[28] = 0; // interlace
  writeU32(png, 29, crc32(png, 12, 29));

  // IDAT chunk header (offset 33)
  const idatStart = 33;
  writeU32(png, idatStart, idatDataLen);
  png[idatStart + 4] = 73; // 'I'
  png[idatStart + 5] = 68; // 'D'
  png[idatStart + 6] = 65; // 'A'
  png[idatStart + 7] = 84; // 'T'

  let o = idatStart + 8;
  png[o++] = 0x78; // CMF: deflate, 32K window
  png[o++] = 0x01; // FLG: no dict, fastest, check bits valid

  // Stream RGB filter rows directly into zlib stored blocks while computing Adler-32.
  let a = 1;
  let b = 0;
  let adlerCount = 0;
  let rawRemaining = rawLen;
  let blockRem = 0;
  let blockIndex = 0;

  const openNextBlock = () => {
    const len = Math.min(MAX_BLOCK, rawRemaining);
    png[o++] = blockIndex === blocks - 1 ? 1 : 0; // BFINAL, BTYPE=00
    png[o++] = len & 0xff;
    png[o++] = (len >>> 8) & 0xff;
    png[o++] = ~len & 0xff;
    png[o++] = (~len >>> 8) & 0xff;
    blockRem = len;
    rawRemaining -= len;
    blockIndex++;
  };

  if (rawLen === 0) {
    openNextBlock();
  }

  let src = 0;
  for (let y = 0; y < h; y++) {
    // Filter byte 0 (none)
    if (blockRem === 0) openNextBlock();
    png[o++] = 0;
    blockRem--;
    // a += 0; b += a
    b += a;
    if (++adlerCount === ADLER_NMAX) {
      a %= ADLER_MOD;
      b %= ADLER_MOD;
      adlerCount = 0;
    }

    let x = 0;
    while (x < w) {
      if (blockRem === 0) openNextBlock();
      const fullPixels = Math.min(w - x, Math.floor(blockRem / 3));
      if (fullPixels > 0) {
        let pxLeft = fullPixels;
        while (pxLeft > 0) {
          const chunkPx = Math.min(pxLeft, Math.floor((ADLER_NMAX - adlerCount) / 3) || 1);
          for (let i = 0; i < chunkPx; i++) {
            const r = pixels[src]!;
            const g = pixels[src + 1]!;
            const bl = pixels[src + 2]!;
            src += 4;
            png[o] = r;
            png[o + 1] = g;
            png[o + 2] = bl;
            o += 3;
            a += r;
            b += a;
            a += g;
            b += a;
            a += bl;
            b += a;
          }
          adlerCount += chunkPx * 3;
          if (adlerCount >= ADLER_NMAX - 3) {
            a %= ADLER_MOD;
            b %= ADLER_MOD;
            adlerCount = 0;
          }
          pxLeft -= chunkPx;
        }
        x += fullPixels;
        blockRem -= fullPixels * 3;
      } else {
        // Pixel spans a 65535-byte stored block boundary
        const r = pixels[src]!;
        const g = pixels[src + 1]!;
        const bl = pixels[src + 2]!;
        src += 4;
        for (let ch = 0; ch < 3; ch++) {
          if (blockRem === 0) openNextBlock();
          const v = ch === 0 ? r : ch === 1 ? g : bl;
          png[o++] = v;
          blockRem--;
          a += v;
          b += a;
          if (++adlerCount === ADLER_NMAX) {
            a %= ADLER_MOD;
            b %= ADLER_MOD;
            adlerCount = 0;
          }
        }
        x++;
      }
    }
  }

  a %= ADLER_MOD;
  b %= ADLER_MOD;
  writeU32(png, o, ((b << 16) | a) >>> 0);
  o += 4;
  writeU32(png, o, crc32(png, idatStart + 4, o));
  o += 4;

  // IEND chunk (offset o..o+11)
  writeU32(png, o, 0);
  png[o + 4] = 73; // 'I'
  png[o + 5] = 69; // 'E'
  png[o + 6] = 78; // 'N'
  png[o + 7] = 68; // 'D'
  writeU32(png, o + 8, 0xae426082);

  return png;
}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function bytesToBase64(bytes: Uint8Array): string {
  let out = "";
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out +=
      B64[(n >>> 18) & 63] +
      B64[(n >>> 12) & 63] +
      B64[(n >>> 6) & 63] +
      B64[n & 63];
  }
  if (i < bytes.length) {
    const n =
      (bytes[i] << 16) | ((i + 1 < bytes.length ? bytes[i + 1] : 0) << 8);
    out += B64[(n >>> 18) & 63] + B64[(n >>> 12) & 63];
    out += i + 1 < bytes.length ? B64[(n >>> 6) & 63] : "=";
    out += "=";
  }
  return out;
}

export interface GradientImage {
  uri: string;
  width: number;
  height: number;
}

export function renderGradientImage(
  input: GradientFrameInput,
  width: number,
  height: number,
  scale: number,
): GradientImage {
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  const pixels = new Uint8ClampedArray(w * h * 4);
  const { bg, blobs } = planGradientFrame(input);
  renderGradientPixels(pixels, w, h, bg, blobs);
  const png = encodePng(pixels, w, h);
  return {
    uri: `data:image/png;base64,${bytesToBase64(png)}`,
    width: w,
    height: h,
  };
}
