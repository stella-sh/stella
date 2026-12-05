// QR Code encoding (ISO/IEC 18004): versions 1-40, error correction L/M/Q/H, numeric,
// alphanumeric and byte segments, mask chosen by penalty score. A port of the `qrcode` package's
// encoder (soldair/node-qrcode 1.5), including its segment optimisation and the shortest-path
// search it runs it with, so a given text and level produce the same symbol it did.

export type QrErrorCorrection = "L" | "M" | "Q" | "H";

export type QrCode = {
  version: number;
  errorCorrection: QrErrorCorrection;
  mask: number;
  size: number;
  modules: Uint8Array;
};

type Mode = { bit: number; ccBits: readonly [number, number, number] };
const NUMERIC: Mode = { bit: 1, ccBits: [10, 12, 14] };
const ALPHANUMERIC: Mode = { bit: 2, ccBits: [9, 11, 13] };
const BYTE: Mode = { bit: 4, ccBits: [8, 16, 16] };

const EC_BITS: Record<QrErrorCorrection, number> = { L: 1, M: 0, Q: 3, H: 2 };
const EC_INDEX: Record<QrErrorCorrection, number> = { L: 0, M: 1, Q: 2, H: 3 };

const CODEWORDS = [
  0, 26, 44, 70, 100, 134, 172, 196, 242, 292, 346, 404, 466, 532, 581, 655, 733, 815, 901, 991, 1085, 1156, 1258, 1364, 1474,
  1588, 1706, 1828, 1921, 2051, 2185, 2323, 2465, 2611, 2761, 2876, 3034, 3196, 3362, 3532, 3706,
];

// Per version, L M Q H.
const EC_BLOCKS = [
  1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 2, 2, 1, 2, 2, 4, 1, 2, 4, 4, 2, 4, 4, 4, 2, 4, 6, 5, 2, 4, 6, 6, 2, 5, 8, 8, 4, 5, 8, 8, 4, 5, 8, 11,
  4, 8, 10, 11, 4, 9, 12, 16, 4, 9, 16, 16, 6, 10, 12, 18, 6, 10, 17, 16, 6, 11, 16, 19, 6, 13, 18, 21, 7, 14, 21, 25, 8, 16, 20, 25,
  8, 17, 23, 25, 9, 17, 23, 34, 9, 18, 25, 30, 10, 20, 27, 32, 12, 21, 29, 35, 12, 23, 34, 37, 12, 25, 34, 40, 13, 26, 35, 42, 14, 28,
  38, 45, 15, 29, 40, 48, 16, 31, 43, 51, 17, 33, 45, 54, 18, 35, 48, 57, 19, 37, 51, 60, 19, 38, 53, 63, 20, 40, 56, 66, 21, 43, 59,
  70, 22, 45, 62, 74, 24, 47, 65, 77, 25, 49, 68, 81,
];
const EC_CODEWORDS = [
  7, 10, 13, 17, 10, 16, 22, 28, 15, 26, 36, 44, 20, 36, 52, 64, 26, 48, 72, 88, 36, 64, 96, 112, 40, 72, 108, 130, 48, 88, 132, 156,
  60, 110, 160, 192, 72, 130, 192, 224, 80, 150, 224, 264, 96, 176, 260, 308, 104, 198, 288, 352, 120, 216, 320, 384, 132, 240, 360,
  432, 144, 280, 408, 480, 168, 308, 448, 532, 180, 338, 504, 588, 196, 364, 546, 650, 224, 416, 600, 700, 224, 442, 644, 750, 252,
  476, 690, 816, 270, 504, 750, 900, 300, 560, 810, 960, 312, 588, 870, 1050, 336, 644, 952, 1110, 360, 700, 1020, 1200, 390, 728,
  1050, 1260, 420, 784, 1140, 1350, 450, 812, 1200, 1440, 480, 868, 1290, 1530, 510, 924, 1350, 1620, 540, 980, 1440, 1710, 570,
  1036, 1530, 1800, 570, 1064, 1590, 1890, 600, 1120, 1680, 1980, 630, 1204, 1770, 2100, 660, 1260, 1860, 2220, 720, 1316, 1950,
  2310, 750, 1372, 2040, 2430,
];

const symbolSize = (version: number) => version * 4 + 17;
const ecBlocks = (version: number, ec: QrErrorCorrection) => EC_BLOCKS[(version - 1) * 4 + EC_INDEX[ec]]!;
const ecCodewords = (version: number, ec: QrErrorCorrection) => EC_CODEWORDS[(version - 1) * 4 + EC_INDEX[ec]]!;
const dataBits = (version: number, ec: QrErrorCorrection) => (CODEWORDS[version]! - ecCodewords(version, ec)) * 8;
const charCountBits = (mode: Mode, version: number) => mode.ccBits[version < 10 ? 0 : version < 27 ? 1 : 2];

const ALPHANUMERIC_CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:";
const utf8 = (text: string) => new TextEncoder().encode(text);

type Segment = { mode: Mode; data: string; length: number };

const bitsLength = (mode: Mode, length: number) =>
  mode === NUMERIC
    ? 10 * Math.floor(length / 3) + (length % 3 ? (length % 3) * 3 + 1 : 0)
    : mode === ALPHANUMERIC
      ? 11 * Math.floor(length / 2) + 6 * (length % 2)
      : length * 8;

type Data = { mode: Mode; count: number; bits: number; write(buffer: BitBuffer): void };

function dataOf(mode: Mode, text: string): Data {
  if (mode === NUMERIC) {
    return {
      mode,
      count: text.length,
      bits: bitsLength(mode, text.length),
      write(buffer) {
        let i = 0;
        for (; i + 3 <= text.length; i += 3) buffer.put(parseInt(text.slice(i, i + 3), 10), 10);
        const rest = text.length - i;
        if (rest > 0) buffer.put(parseInt(text.slice(i), 10), rest * 3 + 1);
      },
    };
  }
  if (mode === ALPHANUMERIC) {
    return {
      mode,
      count: text.length,
      bits: bitsLength(mode, text.length),
      write(buffer) {
        let i = 0;
        for (; i + 2 <= text.length; i += 2) buffer.put(ALPHANUMERIC_CHARS.indexOf(text[i]!) * 45 + ALPHANUMERIC_CHARS.indexOf(text[i + 1]!), 11);
        if (text.length % 2) buffer.put(ALPHANUMERIC_CHARS.indexOf(text[i]!), 6);
      },
    };
  }
  const bytes = utf8(text);
  return {
    mode,
    count: bytes.length,
    bits: bytes.length * 8,
    write(buffer) {
      for (const byte of bytes) buffer.put(byte, 8);
    },
  };
}

const RUNS: Array<[Mode, RegExp]> = [
  [NUMERIC, /[0-9]+/g],
  [ALPHANUMERIC, /[A-Z $%*+\-./:]+/g],
  [BYTE, /[^A-Z0-9 $%*+\-./:]+/g],
];

function rawSegments(text: string): Segment[] {
  const found: Array<Segment & { index: number }> = [];
  for (const [mode, pattern] of RUNS) {
    for (const match of text.matchAll(pattern)) found.push({ mode, data: match[0], length: match[0].length, index: match.index });
  }
  return found.sort((a, b) => a.index - b.index).map(({ mode, data, length }) => ({ mode, data, length }));
}

function candidates(segments: Segment[]): Segment[][] {
  return segments.map((segment) =>
    segment.mode === NUMERIC
      ? [segment, { ...segment, mode: ALPHANUMERIC }, { ...segment, mode: BYTE }]
      : segment.mode === ALPHANUMERIC
        ? [segment, { ...segment, mode: BYTE }]
        : [{ ...segment, length: utf8(segment.data).length }],
  );
}

type Graph = Record<string, Record<string, number>>;

/** The run graph as `qrcode` builds it: edge weights carry a mode switch's header, or the growth of a continued segment. */
function buildGraph(nodes: Segment[][], version: number): { graph: Graph; table: Record<string, { node: Segment; lastCount: number }> } {
  const table: Record<string, { node: Segment; lastCount: number }> = {};
  const graph: Graph = { start: {} };
  let previous = ["start"];
  for (let i = 0; i < nodes.length; i++) {
    const current: string[] = [];
    for (let j = 0; j < nodes[i]!.length; j++) {
      const node = nodes[i]![j]!;
      const key = `${i}${j}`;
      current.push(key);
      table[key] = { node, lastCount: 0 };
      graph[key] = {};
      for (const id of previous) {
        const before = table[id];
        if (before && before.node.mode === node.mode) {
          graph[id]![key] = bitsLength(node.mode, before.lastCount + node.length) - bitsLength(node.mode, before.lastCount);
          before.lastCount += node.length;
        } else {
          if (before) before.lastCount = node.length;
          graph[id]![key] = bitsLength(node.mode, node.length) + 4 + charCountBits(node.mode, version);
        }
      }
    }
    previous = current;
  }
  for (const id of previous) graph[id]!.end = 0;
  return { graph, table };
}

/** dijkstrajs' search, which `qrcode` runs: a sorted queue, and an edge replaces a path only when strictly shorter. */
function shortestPath(graph: Graph, from: string, to: string): string[] {
  const predecessors: Record<string, string> = {};
  const costs: Record<string, number> = { [from]: 0 };
  const open: Array<{ value: string; cost: number }> = [{ value: from, cost: 0 }];
  while (open.length > 0) {
    const { value: u, cost } = open.shift()!;
    const adjacent = graph[u] ?? {};
    for (const v in adjacent) {
      const through = cost + adjacent[v]!;
      if (costs[v] === undefined || costs[v]! > through) {
        costs[v] = through;
        open.push({ value: v, cost: through });
        open.sort((a, b) => a.cost - b.cost);
        predecessors[v] = u;
      }
    }
  }
  const path: string[] = [];
  for (let u: string | undefined = to; u; u = predecessors[u]) path.push(u);
  return path.reverse();
}

function optimalSegments(text: string, version: number): Data[] {
  const { graph, table } = buildGraph(candidates(rawSegments(text)), version);
  const path = shortestPath(graph, "start", "end");
  const merged: Array<{ mode: Mode; data: string }> = [];
  for (const id of path.slice(1, -1)) {
    const { mode, data } = table[id]!.node;
    const last = merged[merged.length - 1];
    if (last && last.mode === mode) last.data += data;
    else merged.push({ mode, data });
  }
  return merged.map(({ mode, data }) => dataOf(mode, data));
}

function bestVersion(segments: Data[], ec: QrErrorCorrection): number | undefined {
  for (let version = 1; version <= 40; version++) {
    if (segments.length === 0) return 1;
    if (segments.length === 1) {
      const [{ mode, count }] = segments as [Data];
      const usable = dataBits(version, ec) - (charCountBits(mode, version) + 4);
      const capacity = mode === NUMERIC ? Math.floor((usable / 10) * 3) : mode === ALPHANUMERIC ? Math.floor((usable / 11) * 2) : Math.floor(usable / 8);
      if (count <= capacity) return version;
      continue;
    }
    const total = segments.reduce((sum, data) => sum + charCountBits(data.mode, version) + 4 + data.bits, 0);
    if (total <= dataBits(version, ec)) return version;
  }
  return undefined;
}

class BitBuffer {
  bytes: number[] = [];
  length = 0;
  put(value: number, bits: number) {
    for (let i = bits - 1; i >= 0; i--) this.putBit(((value >>> i) & 1) === 1);
  }
  putBit(bit: boolean) {
    const index = this.length >> 3;
    if (this.bytes.length <= index) this.bytes.push(0);
    if (bit) this.bytes[index]! |= 0x80 >>> (this.length % 8);
    this.length++;
  }
}

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i++) {
  GF_EXP[i] = x;
  GF_LOG[x] = i;
  x <<= 1;
  if (x & 0x100) x ^= 0x11d;
}
for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255]!;
const gfMul = (x: number, y: number) => (x === 0 || y === 0 ? 0 : GF_EXP[GF_LOG[x]! + GF_LOG[y]!]!);

function generator(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    for (let a = 0; a < poly.length; a++) {
      next[a]! ^= gfMul(poly[a]!, 1);
      next[a + 1]! ^= gfMul(poly[a]!, GF_EXP[i]!);
    }
    poly = next;
  }
  return poly;
}

function reedSolomon(data: Uint8Array, divisor: Uint8Array): Uint8Array {
  const degree = divisor.length - 1;
  let result = new Uint8Array(data.length + degree);
  result.set(data);
  while (result.length - divisor.length >= 0) {
    const coefficient = result[0]!;
    for (let i = 0; i < divisor.length; i++) result[i]! ^= gfMul(divisor[i]!, coefficient);
    let offset = 0;
    while (offset < result.length && result[offset] === 0) offset++;
    result = result.slice(offset);
  }
  if (result.length === degree) return result;
  const padded = new Uint8Array(degree);
  padded.set(result, degree - result.length);
  return padded;
}

function codewords(segments: Data[], version: number, ec: QrErrorCorrection): Uint8Array {
  const buffer = new BitBuffer();
  for (const data of segments) {
    buffer.put(data.mode.bit, 4);
    buffer.put(data.count, charCountBits(data.mode, version));
    data.write(buffer);
  }
  const capacity = dataBits(version, ec);
  if (buffer.length + 4 <= capacity) buffer.put(0, 4);
  while (buffer.length % 8 !== 0) buffer.putBit(false);
  for (let i = 0, pad = (capacity - buffer.length) / 8; i < pad; i++) buffer.put(i % 2 ? 0x11 : 0xec, 8);

  const total = CODEWORDS[version]!;
  const dataTotal = total - ecCodewords(version, ec);
  const blocks = ecBlocks(version, ec);
  const group2 = total % blocks;
  const group1 = blocks - group2;
  const dataInGroup1 = Math.floor(dataTotal / blocks);
  const ecCount = Math.floor(total / blocks) - dataInGroup1;
  const divisor = generator(ecCount);
  const bytes = new Uint8Array(buffer.bytes);
  const dataBlocks: Uint8Array[] = [];
  const ecBlocksOut: Uint8Array[] = [];
  let offset = 0;
  let longest = 0;
  for (let b = 0; b < blocks; b++) {
    const size = b < group1 ? dataInGroup1 : dataInGroup1 + 1;
    const block = bytes.slice(offset, offset + size);
    dataBlocks.push(block);
    ecBlocksOut.push(reedSolomon(block, divisor));
    offset += size;
    longest = Math.max(longest, size);
  }
  const out = new Uint8Array(total);
  let index = 0;
  for (let i = 0; i < longest; i++) for (const block of dataBlocks) if (i < block.length) out[index++] = block[i]!;
  for (let i = 0; i < ecCount; i++) for (const block of ecBlocksOut) out[index++] = block[i]!;
  return out;
}

class Matrix {
  readonly data: Uint8Array;
  readonly reserved: Uint8Array;
  constructor(readonly size: number) {
    this.data = new Uint8Array(size * size);
    this.reserved = new Uint8Array(size * size);
  }
  set(row: number, col: number, dark: boolean | number, reserved = false) {
    const index = row * this.size + col;
    this.data[index] = Number(dark);
    if (reserved) this.reserved[index] = 1;
  }
  get(row: number, col: number) {
    return this.data[row * this.size + col]!;
  }
  isReserved(row: number, col: number) {
    return this.reserved[row * this.size + col] === 1;
  }
}

const bchDigit = (value: number) => {
  let digit = 0;
  for (let v = value; v !== 0; v >>>= 1) digit++;
  return digit;
};
const G15 = (1 << 10) | (1 << 8) | (1 << 5) | (1 << 4) | (1 << 2) | (1 << 1) | 1;
const G15_MASK = (1 << 14) | (1 << 12) | (1 << 10) | (1 << 4) | (1 << 1);
const G18 = (1 << 12) | (1 << 11) | (1 << 10) | (1 << 9) | (1 << 8) | (1 << 5) | (1 << 2) | 1;

const bch = (value: number, shift: number, poly: number) => {
  let d = value << shift;
  while (bchDigit(d) - bchDigit(poly) >= 0) d ^= poly << (bchDigit(d) - bchDigit(poly));
  return (value << shift) | d;
};
const formatBits = (ec: QrErrorCorrection, mask: number) => bch((EC_BITS[ec] << 3) | mask, 10, G15) ^ G15_MASK;

function alignmentCoords(version: number): number[] {
  if (version === 1) return [];
  const count = Math.floor(version / 7) + 2;
  const size = symbolSize(version);
  const interval = size === 145 ? 26 : Math.ceil((size - 13) / (2 * count - 2)) * 2;
  const positions = [size - 7];
  for (let i = 1; i < count - 1; i++) positions[i] = positions[i - 1]! - interval;
  positions.push(6);
  return positions.reverse();
}

function drawFunctionPatterns(matrix: Matrix, version: number) {
  const { size } = matrix;
  for (const [row, col] of [[0, 0], [size - 7, 0], [0, size - 7]] as const) {
    for (let r = -1; r <= 7; r++) {
      if (row + r <= -1 || size <= row + r) continue;
      for (let c = -1; c <= 7; c++) {
        if (col + c <= -1 || size <= col + c) continue;
        const dark = (r >= 0 && r <= 6 && (c === 0 || c === 6)) || (c >= 0 && c <= 6 && (r === 0 || r === 6)) || (r >= 2 && r <= 4 && c >= 2 && c <= 4);
        matrix.set(row + r, col + c, dark, true);
      }
    }
  }
  for (let r = 8; r < size - 8; r++) {
    matrix.set(r, 6, r % 2 === 0, true);
    matrix.set(6, r, r % 2 === 0, true);
  }
  const coords = alignmentCoords(version);
  for (let i = 0; i < coords.length; i++) {
    for (let j = 0; j < coords.length; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === coords.length - 1) || (i === coords.length - 1 && j === 0)) continue;
      for (let r = -2; r <= 2; r++) {
        for (let c = -2; c <= 2; c++) {
          matrix.set(coords[i]! + r, coords[j]! + c, r === -2 || r === 2 || c === -2 || c === 2 || (r === 0 && c === 0), true);
        }
      }
    }
  }
}

function drawFormat(matrix: Matrix, ec: QrErrorCorrection, mask: number) {
  const { size } = matrix;
  const bits = formatBits(ec, mask);
  for (let i = 0; i < 15; i++) {
    const dark = ((bits >> i) & 1) === 1;
    if (i < 6) matrix.set(i, 8, dark, true);
    else if (i < 8) matrix.set(i + 1, 8, dark, true);
    else matrix.set(size - 15 + i, 8, dark, true);
    if (i < 8) matrix.set(8, size - i - 1, dark, true);
    else if (i < 9) matrix.set(8, 15 - i - 1 + 1, dark, true);
    else matrix.set(8, 15 - i - 1, dark, true);
  }
  matrix.set(size - 8, 8, true, true);
}

function drawVersion(matrix: Matrix, version: number) {
  const bits = bch(version, 12, G18);
  for (let i = 0; i < 18; i++) {
    const row = Math.floor(i / 3);
    const col = (i % 3) + matrix.size - 8 - 3;
    const dark = ((bits >> i) & 1) === 1;
    matrix.set(row, col, dark, true);
    matrix.set(col, row, dark, true);
  }
}

function drawData(matrix: Matrix, data: Uint8Array) {
  const { size } = matrix;
  let direction = -1;
  let row = size - 1;
  let bit = 7;
  let byte = 0;
  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col--;
    for (;;) {
      for (let c = 0; c < 2; c++) {
        if (matrix.isReserved(row, col - c)) continue;
        matrix.set(row, col - c, byte < data.length && ((data[byte]! >>> bit) & 1) === 1);
        if (--bit === -1) {
          byte++;
          bit = 7;
        }
      }
      row += direction;
      if (row < 0 || size <= row) {
        row -= direction;
        direction = -direction;
        break;
      }
    }
  }
}

const MASKS: Array<(i: number, j: number) => boolean> = [
  (i, j) => (i + j) % 2 === 0,
  (i) => i % 2 === 0,
  (_i, j) => j % 3 === 0,
  (i, j) => (i + j) % 3 === 0,
  (i, j) => (Math.floor(i / 2) + Math.floor(j / 3)) % 2 === 0,
  (i, j) => ((i * j) % 2) + ((i * j) % 3) === 0,
  (i, j) => (((i * j) % 2) + ((i * j) % 3)) % 2 === 0,
  (i, j) => (((i * j) % 3) + ((i + j) % 2)) % 2 === 0,
];

function applyMask(matrix: Matrix, mask: number) {
  const at = MASKS[mask]!;
  for (let col = 0; col < matrix.size; col++) {
    for (let row = 0; row < matrix.size; row++) {
      if (!matrix.isReserved(row, col)) matrix.data[row * matrix.size + col]! ^= Number(at(row, col));
    }
  }
}

function penalty(matrix: Matrix): number {
  const { size } = matrix;
  let points = 0;
  for (let row = 0; row < size; row++) {
    let sameInRow = 0;
    let sameInCol = 0;
    let lastInRow = -1;
    let lastInCol = -1;
    for (let col = 0; col < size; col++) {
      const across = matrix.get(row, col);
      if (across === lastInRow) sameInRow++;
      else {
        if (sameInRow >= 5) points += 3 + (sameInRow - 5);
        lastInRow = across;
        sameInRow = 1;
      }
      const down = matrix.get(col, row);
      if (down === lastInCol) sameInCol++;
      else {
        if (sameInCol >= 5) points += 3 + (sameInCol - 5);
        lastInCol = down;
        sameInCol = 1;
      }
    }
    if (sameInRow >= 5) points += 3 + (sameInRow - 5);
    if (sameInCol >= 5) points += 3 + (sameInCol - 5);
  }
  let blocks = 0;
  for (let row = 0; row < size - 1; row++) {
    for (let col = 0; col < size - 1; col++) {
      const sum = matrix.get(row, col) + matrix.get(row, col + 1) + matrix.get(row + 1, col) + matrix.get(row + 1, col + 1);
      if (sum === 4 || sum === 0) blocks++;
    }
  }
  points += blocks * 3;
  let finders = 0;
  for (let row = 0; row < size; row++) {
    let across = 0;
    let down = 0;
    for (let col = 0; col < size; col++) {
      across = ((across << 1) & 0x7ff) | matrix.get(row, col);
      if (col >= 10 && (across === 0x5d0 || across === 0x05d)) finders++;
      down = ((down << 1) & 0x7ff) | matrix.get(col, row);
      if (col >= 10 && (down === 0x5d0 || down === 0x05d)) finders++;
    }
  }
  points += finders * 40;
  let dark = 0;
  for (const module of matrix.data) dark += module;
  points += Math.abs(Math.ceil((dark * 100) / matrix.data.length / 5) - 10) * 10;
  return points;
}

export function encodeQr(text: string, options: { errorCorrection?: QrErrorCorrection; version?: number; mask?: number } = {}): QrCode {
  if (text === "") throw new Error("No input text");
  const ec = options.errorCorrection ?? "M";
  const estimated = options.version ?? bestVersion(rawSegments(text).map((segment) => dataOf(segment.mode, segment.data)), ec);
  const segments = optimalSegments(text, estimated ?? 40);
  const fits = bestVersion(segments, ec);
  if (!fits) throw new Error("The amount of data is too big to be stored in a QR Code");
  const version = options.version ?? fits;
  if (version < fits) throw new Error(`QR Code version ${version} can't hold this text; it needs version ${fits}`);

  const matrix = new Matrix(symbolSize(version));
  drawFunctionPatterns(matrix, version);
  drawFormat(matrix, ec, 0);
  if (version >= 7) drawVersion(matrix, version);
  drawData(matrix, codewords(segments, version, ec));
  let mask = options.mask;
  if (mask === undefined) {
    let lowest = Infinity;
    for (let candidate = 0; candidate < MASKS.length; candidate++) {
      drawFormat(matrix, ec, candidate);
      applyMask(matrix, candidate);
      const score = penalty(matrix);
      applyMask(matrix, candidate);
      if (score < lowest) {
        lowest = score;
        mask = candidate;
      }
    }
  }
  applyMask(matrix, mask!);
  drawFormat(matrix, ec, mask!);
  return { version, errorCorrection: ec, mask: mask!, size: matrix.size, modules: matrix.data };
}

export function qrSvgPath(qr: QrCode, margin = 0): string {
  let d = "";
  for (let row = 0; row < qr.size; row++) {
    for (let col = 0; col < qr.size; ) {
      if (!qr.modules[row * qr.size + col]) {
        col++;
        continue;
      }
      let run = 1;
      while (col + run < qr.size && qr.modules[row * qr.size + col + run]) run++;
      d += `M${col + margin} ${row + margin}h${run}v1h-${run}z`;
      col += run;
    }
  }
  return d;
}

export type QrSvgOptions = {
  errorCorrection?: QrErrorCorrection;
  margin?: number;
  width?: number;
  dark?: string;
  light?: string;
};

export function qrSvg(text: string, options: QrSvgOptions = {}): string {
  const qr = encodeQr(text, { errorCorrection: options.errorCorrection });
  const margin = options.margin ?? 4;
  const side = qr.size + margin * 2;
  const width = options.width ?? side;
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${width}" viewBox="0 0 ${side} ${side}" shape-rendering="crispEdges">` +
    `<rect width="${side}" height="${side}" fill="${options.light ?? "#ffffff"}"/>` +
    `<path fill="${options.dark ?? "#000000"}" d="${qrSvgPath(qr, margin)}"/></svg>`
  );
}

export const qrSvgDataUrl = (text: string, options: QrSvgOptions = {}): string =>
  `data:image/svg+xml;charset=utf-8,${encodeURIComponent(qrSvg(text, options))}`;
