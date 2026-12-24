/** Length and picture size of a source file, read from its header: a few ranged reads, never the whole file. */
export type SourceShape = { seconds?: number; width?: number; height?: number };

const TIMEOUT_MS = 10_000;
const IMAGE_HEAD_BYTES = 256 * 1024;
const MAX_MOOV_BYTES = 8 * 1024 * 1024;
const MAX_TOP_BOXES = 32;

type Source = { read(start: number, length: number): Promise<Uint8Array> };

const inline = (uri: string): Source => {
  const binary = atob(uri.slice(uri.indexOf(",") + 1).replace(/\s+/g, ""));
  return {
    read: async (start, length) => Uint8Array.from(binary.slice(start, start + length), (char) => char.charCodeAt(0)),
  };
};

const remote = (url: string): Source => ({
  read: async (start, length) => {
    const response = await fetch(url, {
      headers: { range: `bytes=${start}-${start + length - 1}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok || !response.body) throw new Error(`The source answered ${response.status}.`);
    // A host that ignores ranges sends the file from its first byte.
    let skip = response.status === 206 ? 0 : start;
    const out = new Uint8Array(length);
    let filled = 0;
    const reader = response.body.getReader();
    while (filled < length) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value.subarray(Math.min(skip, value.byteLength));
      skip -= value.byteLength - chunk.byteLength;
      const take = chunk.subarray(0, length - filled);
      out.set(take, filled);
      filled += take.byteLength;
    }
    await reader.cancel().catch(() => undefined);
    return out.subarray(0, filled);
  },
});

const sourceOf = (url: string): Source | null =>
  /^data:[^;,\s]+;base64,/i.test(url) ? inline(url) : /^https:\/\//i.test(url) ? remote(url) : null;

const viewOf = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const typeAt = (bytes: Uint8Array, at: number) => String.fromCharCode(...bytes.subarray(at, at + 4));

type Box = { type: string; start: number; end: number };

const boxesIn = (bytes: Uint8Array, from: number, to: number): Box[] => {
  const view = viewOf(bytes);
  const boxes: Box[] = [];
  let at = from;
  while (at + 8 <= to) {
    const small = view.getUint32(at);
    const large = small === 1 && at + 16 <= to;
    const size = large ? Number(view.getBigUint64(at + 8)) : small === 0 ? to - at : small;
    if (size < 8) break;
    boxes.push({ type: typeAt(bytes, at + 4), start: at + (large ? 16 : 8), end: Math.min(to, at + size) });
    at += size;
  }
  return boxes;
};

const movieShape = (moov: Uint8Array): SourceShape => {
  const view = viewOf(moov);
  const top = boxesIn(moov, 0, moov.byteLength);
  const shape: SourceShape = {};
  const header = top.find((box) => box.type === "mvhd");
  if (header) {
    const wide = moov[header.start] === 1;
    const scale = view.getUint32(header.start + (wide ? 20 : 12));
    const duration = wide ? Number(view.getBigUint64(header.start + 24)) : view.getUint32(header.start + 16);
    if (scale > 0 && duration > 0) shape.seconds = duration / scale;
  }
  for (const track of top.filter((box) => box.type === "trak")) {
    const tkhd = boxesIn(moov, track.start, track.end).find((box) => box.type === "tkhd");
    if (!tkhd) continue;
    const matrix = tkhd.start + (moov[tkhd.start] === 1 ? 52 : 40);
    const width = view.getUint32(matrix + 36) / 65_536;
    const height = view.getUint32(matrix + 40) / 65_536;
    if (!width || !height) continue;
    const turned = view.getInt32(matrix) === 0;
    return { ...shape, width: turned ? height : width, height: turned ? width : height };
  }
  return shape;
};

export const videoShape = async (url: string): Promise<SourceShape> => {
  try {
    const source = sourceOf(url);
    if (!source) return {};
    let at = 0;
    for (let count = 0; count < MAX_TOP_BOXES; count += 1) {
      const head = await source.read(at, 16);
      if (head.byteLength < 8) return {};
      const view = viewOf(head);
      const small = view.getUint32(0);
      const large = small === 1 && head.byteLength === 16;
      const size = large ? Number(view.getBigUint64(8)) : small;
      const headerBytes = large ? 16 : 8;
      if (typeAt(head, 4) === "moov") {
        const length = small === 0 ? MAX_MOOV_BYTES : size - headerBytes;
        return length > MAX_MOOV_BYTES ? {} : movieShape(await source.read(at + headerBytes, length));
      }
      if (size < 8) return {};
      at += size;
    }
  } catch {
  }
  return {};
};

const jpegShape = (bytes: Uint8Array): SourceShape => {
  const view = viewOf(bytes);
  let at = 2;
  while (at + 9 < bytes.byteLength) {
    if (bytes[at] !== 0xff) return {};
    const marker = bytes[at + 1]!;
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: view.getUint16(at + 5), width: view.getUint16(at + 7) };
    }
    at += 2 + view.getUint16(at + 2);
  }
  return {};
};

const webpShape = (bytes: Uint8Array): SourceShape => {
  const view = viewOf(bytes);
  const at24 = (at: number) => bytes[at]! | (bytes[at + 1]! << 8) | (bytes[at + 2]! << 16);
  switch (typeAt(bytes, 12)) {
    case "VP8X":
      return { width: at24(24) + 1, height: at24(27) + 1 };
    case "VP8L": {
      const bits = view.getUint32(21, true);
      return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
    case "VP8 ":
      return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff };
    default:
      return {};
  }
};

export const imageShape = async (url: string): Promise<SourceShape> => {
  try {
    const bytes = await sourceOf(url)?.read(0, IMAGE_HEAD_BYTES);
    if (!bytes || bytes.byteLength < 30) return {};
    const view = viewOf(bytes);
    if (typeAt(bytes, 1).startsWith("PNG")) return { width: view.getUint32(16), height: view.getUint32(20) };
    if (typeAt(bytes, 0).startsWith("GIF")) return { width: view.getUint16(6, true), height: view.getUint16(8, true) };
    if (bytes[0] === 0xff && bytes[1] === 0xd8) return jpegShape(bytes);
    if (typeAt(bytes, 0) === "RIFF" && typeAt(bytes, 8) === "WEBP") return webpShape(bytes);
  } catch {
  }
  return {};
};
