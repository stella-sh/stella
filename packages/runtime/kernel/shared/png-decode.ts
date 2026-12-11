import { inflateSync } from "node:zlib";

export type DecodedPng = Readonly<{
  width: number;
  height: number;
  rgba: Uint8Array;
}>;

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

const CHANNELS: Readonly<Record<number, number>> = {
  0: 1, // greyscale
  2: 3, // RGB
  4: 2, // greyscale + alpha
  6: 4, // RGBA
};

export const decodePng = (bytes: Uint8Array): DecodedPng | null => {
  if (bytes.length < 8) return null;
  for (let index = 0; index < 8; index += 1) {
    if (bytes[index] !== PNG_SIGNATURE[index]) return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;
  let width = 0;
  let height = 0;
  let channels = 0;
  const idat: Uint8Array[] = [];
  while (offset + 8 <= bytes.length) {
    const length = view.getUint32(offset);
    const type = String.fromCharCode(
      bytes[offset + 4]!,
      bytes[offset + 5]!,
      bytes[offset + 6]!,
      bytes[offset + 7]!,
    );
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.length) return null;
    if (type === "IHDR") {
      width = view.getUint32(dataStart);
      height = view.getUint32(dataStart + 4);
      const bitDepth = bytes[dataStart + 8];
      const colorType = bytes[dataStart + 9]!;
      const interlace = bytes[dataStart + 12];
      channels = CHANNELS[colorType] ?? 0;
      if (bitDepth !== 8 || interlace !== 0 || channels === 0) return null;
    } else if (type === "IDAT") {
      idat.push(bytes.subarray(dataStart, dataEnd));
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + 4;
  }
  if (width <= 0 || height <= 0 || channels === 0 || idat.length === 0) {
    return null;
  }
  let raw: Uint8Array;
  try {
    raw = inflateSync(idat.length === 1 ? idat[0]! : Buffer.concat(idat));
  } catch {
    return null;
  }
  const stride = width * channels;
  if (raw.length < height * (stride + 1)) return null;
  const pixels = new Uint8Array(height * stride);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)]!;
    const source = y * (stride + 1) + 1;
    const row = y * stride;
    const previous = row - stride;
    switch (filter) {
      case 0:
        pixels.set(raw.subarray(source, source + stride), row);
        break;
      case 1:
        for (let x = 0; x < channels; x += 1) {
          pixels[row + x] = raw[source + x]!;
        }
        for (let x = channels; x < stride; x += 1) {
          pixels[row + x] = (raw[source + x]! + pixels[row + x - channels]!) & 0xff;
        }
        break;
      case 2:
        if (y === 0) {
          pixels.set(raw.subarray(source, source + stride), row);
        } else {
          for (let x = 0; x < stride; x += 1) {
            pixels[row + x] = (raw[source + x]! + pixels[previous + x]!) & 0xff;
          }
        }
        break;
      case 3:
        if (y === 0) {
          for (let x = 0; x < channels; x += 1) {
            pixels[row + x] = raw[source + x]!;
          }
          for (let x = channels; x < stride; x += 1) {
            pixels[row + x] = (raw[source + x]! + (pixels[row + x - channels]! >> 1)) & 0xff;
          }
        } else {
          for (let x = 0; x < channels; x += 1) {
            pixels[row + x] = (raw[source + x]! + (pixels[previous + x]! >> 1)) & 0xff;
          }
          for (let x = channels; x < stride; x += 1) {
            pixels[row + x] =
              (raw[source + x]! + ((pixels[row + x - channels]! + pixels[previous + x]!) >> 1)) & 0xff;
          }
        }
        break;
      case 4:
        if (y === 0) {
          for (let x = 0; x < channels; x += 1) {
            pixels[row + x] = raw[source + x]!;
          }
          for (let x = channels; x < stride; x += 1) {
            pixels[row + x] = (raw[source + x]! + pixels[row + x - channels]!) & 0xff;
          }
        } else {
          for (let x = 0; x < channels; x += 1) {
            pixels[row + x] = (raw[source + x]! + pixels[previous + x]!) & 0xff;
          }
          for (let x = channels; x < stride; x += 1) {
            const left = pixels[row + x - channels]!;
            const up = pixels[previous + x]!;
            const upLeft = pixels[previous + x - channels]!;
            const pa = up - upLeft;
            const pb = left - upLeft;
            const pc = pa + pb;
            const toLeft = pa < 0 ? -pa : pa;
            const toUp = pb < 0 ? -pb : pb;
            const toUpLeft = pc < 0 ? -pc : pc;
            const predicted = toLeft <= toUp && toLeft <= toUpLeft ? left : toUp <= toUpLeft ? up : upLeft;
            pixels[row + x] = (raw[source + x]! + predicted) & 0xff;
          }
        }
        break;
      default:
        return null;
    }
  }
  if (channels === 4) return { width, height, rgba: pixels };
  const totalPixels = width * height;
  const rgba = new Uint8Array(totalPixels * 4);
  if (channels === 3) {
    for (let src = 0, dst = 0; dst < totalPixels * 4; src += 3, dst += 4) {
      rgba[dst] = pixels[src]!;
      rgba[dst + 1] = pixels[src + 1]!;
      rgba[dst + 2] = pixels[src + 2]!;
      rgba[dst + 3] = 255;
    }
  } else if (channels === 2) {
    for (let src = 0, dst = 0; dst < totalPixels * 4; src += 2, dst += 4) {
      const grey = pixels[src]!;
      rgba[dst] = grey;
      rgba[dst + 1] = grey;
      rgba[dst + 2] = grey;
      rgba[dst + 3] = pixels[src + 1]!;
    }
  } else {
    for (let src = 0, dst = 0; src < totalPixels; src += 1, dst += 4) {
      const grey = pixels[src]!;
      rgba[dst] = grey;
      rgba[dst + 1] = grey;
      rgba[dst + 2] = grey;
      rgba[dst + 3] = 255;
    }
  }
  return { width, height, rgba };
};
