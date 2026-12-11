import type { VectorPath } from "../vector-path";
import { C } from "./palette";

export type Point = [number, number];
export type Map = (u: number, v: number) => Point;

const f1 = (v: number) => Math.round(v * 10) / 10;

/** The projection that carries the rectangle (0,0)–(pw,ph) onto the four screen corners given clockwise from its top left: a flat plate seen in perspective. */
export function plate(pw: number, ph: number, [p0, p1, p2, p3]: [Point, Point, Point, Point]): Map {
  const dx1 = p1[0] - p2[0];
  const dx2 = p3[0] - p2[0];
  const dy1 = p1[1] - p2[1];
  const dy2 = p3[1] - p2[1];
  const sx = p0[0] - p1[0] + p2[0] - p3[0];
  const sy = p0[1] - p1[1] + p2[1] - p3[1];
  const det = dx1 * dy2 - dy1 * dx2;
  const g = (sx * dy2 - sy * dx2) / det;
  const h = (dx1 * sy - dy1 * sx) / det;
  const a = p1[0] - p0[0] + g * p1[0];
  const b = p3[0] - p0[0] + h * p3[0];
  const d = p1[1] - p0[1] + g * p1[1];
  const e = p3[1] - p0[1] + h * p3[1];
  return (x, y) => {
    const u = x / pw;
    const v = y / ph;
    const k = g * u + h * v + 1;
    return [(a * u + b * v + p0[0]) / k, (d * u + e * v + p0[1]) / k];
  };
}

/** A closed outline through `points`, each carried by `map`. */
export function outline(map: Map, points: number[]): string {
  let d = "";
  for (let i = 0; i < points.length; i += 2) {
    const [x, y] = map(points[i]!, points[i + 1]!);
    d += `${i ? "L" : "M"}${f1(x)} ${f1(y)}`;
  }
  return `${d}Z`;
}

/**
 * The display's plotter lettering: each character as strokes on a grid 4 wide and 6 tall, a point
 * as two digits. Drawn by a vector, it can be carried by any projection and it cuts like the rest.
 */
const STROKES: Record<string, string> = {
  A: "06 03 20 43 46,04 44",
  B: "00 30 41 42 33 03,33 44 45 36 06 00",
  C: "41 30 10 01 05 16 36 45",
  D: "00 30 41 45 36 06 00",
  E: "40 00 06 46,03 33",
  F: "40 00 06,03 33",
  G: "41 30 10 01 05 16 36 45 43 23",
  H: "00 06,40 46,03 43",
  I: "10 30,20 26,16 36",
  J: "40 45 36 16 05",
  K: "00 06,40 03 46",
  L: "00 06 46",
  M: "06 00 23 40 46",
  N: "06 00 46 40",
  O: "10 30 41 45 36 16 05 01 10",
  P: "06 00 30 41 42 33 03",
  Q: "10 30 41 45 36 16 05 01 10,24 46",
  R: "06 00 30 41 42 33 03,23 46",
  S: "41 30 10 01 02 13 33 44 45 36 16 05",
  T: "00 40,20 26",
  U: "00 05 16 36 45 40",
  V: "00 26 40",
  W: "00 16 22 36 40",
  X: "00 46,40 06",
  Y: "00 23 40,23 26",
  Z: "00 40 06 46",
  "0": "10 30 41 45 36 16 05 01 10,14 32",
  "1": "11 20 26,16 36",
  "2": "01 10 30 41 42 06 46",
  "3": "01 10 30 41 42 33 13,33 44 45 36 16 05",
  "4": "36 30 04 44",
  "5": "40 00 03 33 44 45 36 16 05",
  "6": "41 30 10 01 05 16 36 45 44 33 03",
  "7": "00 40 26",
  "8": "10 30 41 42 33 13 02 01 10,13 04 05 16 36 45 44 33",
  "9": "05 16 36 45 41 30 10 01 02 13 43",
  "-": "13 33",
  "+": "13 33,22 24",
  ".": "25 26",
  ":": "21 22,24 25",
  "/": "06 40",
  "%": "06 40,00 01,45 46",
  ">": "11 33 15",
  "#": "12 42,14 44,10 16,30 36",
};

/** Whether the lettering has every character of `text`. */
export const lettered = (text: string) => [...text].every((ch) => ch === " " || ch in STROKES);

/** The advance of one character for lettering `size` tall. */
export const advance = (size: number) => size * 0.86;

/** `text` in the display's lettering, `size` tall, its top left at (x, y) in the space `map` carries. */
export function letters(text: string, x: number, y: number, size: number, map?: Map): string {
  const unit = size / 6;
  const step = advance(size);
  let d = "";
  for (let i = 0; i < text.length; i++) {
    const strokes = STROKES[text[i]!];
    if (!strokes) continue;
    const ox = x + i * step;
    let start = true;
    for (let k = 0; k < strokes.length; k++) {
      const ch = strokes.charCodeAt(k);
      if (ch === 44) start = true;
      if (ch < 48) continue;
      const px = ox + (ch - 48) * unit;
      const py = y + (strokes.charCodeAt(++k) - 48) * unit;
      const [sx, sy] = map ? map(px, py) : [px, py];
      d += `${start ? "M" : "L"}${f1(sx)} ${f1(sy)}`;
      start = false;
    }
  }
  return d;
}

const HEX = [-1, 0, -0.5, -0.866, 0.5, -0.866, 1, 0, 0.5, 0.866, -0.5, 0.866];

export type Tile = { cx: number; cy: number; /** Its place in the order tiles come on. */ rank: number };

/** The emergency wall's tiles, on a plate `cols` by `rows` tiles in size, ordered outward from one corner. */
export function tileWall(cols: number, rows: number, corner: number): Tile[] {
  const tiles: Tile[] = [];
  for (let col = -1; col <= cols; col++) for (let row = -1; row <= rows; row++) tiles.push({ cx: col * 1.5 + 1, cy: row * 1.732 + (col & 1 ? 0.866 : 0) + 0.866, rank: 0 });
  const from: Point = [corner & 1 ? cols * 1.5 : 0, corner & 2 ? rows * 1.732 : 0];
  [...tiles].sort((a, b) => Math.hypot(a.cx - from[0], a.cy - from[1]) - Math.hypot(b.cx - from[0], b.cy - from[1])).forEach((tile, place) => (tile.rank = place));
  return tiles;
}

/**
 * One emergency tile as it stands on its plate: `turn` is how far it has turned to face us (0 edge
 * on, 1 flat), `lit` whether it is the bright state. The word is lettered across it when it can be.
 */
export function tilePaths(out: VectorPath[], map: Map, tile: Tile, turn: number, lit: boolean, word: string) {
  const { cx, cy } = tile;
  const face: number[] = [];
  for (let i = 0; i < 12; i += 2) face.push(cx + HEX[i]! * 0.9, cy + HEX[i + 1]! * 0.9 * turn);
  const ink = lit ? C.black : C.red;
  out.push({ d: outline(map, face), fill: lit ? C.red : C.redDeep, ...(lit ? {} : { stroke: C.redDim, strokeWidth: 1 }) });
  if (turn < 0.5) return;
  const mark = (dir: number) => outline(map, [cx, cy + dir * 0.64 * turn, cx + 0.2, cy + dir * 0.34 * turn, cx - 0.2, cy + dir * 0.34 * turn]);
  out.push({ d: mark(-1) + mark(1), fill: ink });
  const [ax, ay] = map(cx - 0.5, cy);
  const [bx, by] = map(cx + 0.5, cy);
  const scale = Math.hypot(bx - ax, by - ay);
  if (word) {
    const size = Math.min(0.36, 1.5 / (word.length * 0.86));
    out.push({ d: letters(word, cx - (advance(size) * word.length - size * 0.2) / 2, cy - (size / 2) * turn, size * turn, map), stroke: ink, strokeWidth: Math.max(1, scale * size * 0.17), cap: "butt" });
  } else {
    out.push({ d: outline(map, [cx - 0.62, cy - 0.1 * turn, cx + 0.62, cy - 0.1 * turn, cx + 0.62, cy + 0.1 * turn, cx - 0.62, cy + 0.1 * turn]), fill: ink });
  }
}
