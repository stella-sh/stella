import type { VectorPath } from "../vector-path";
import { C, hash, hexPath, pad } from "./palette";
import { advance, letters, outline, plate, tilePaths, tileWall, type Tile } from "./project";

/** What a program draws from: the bay's size, the open viewport in it, how far the program has run, and what the display knows. */
export type Shot = {
  w: number;
  h: number;
  /** The viewport's top and bottom edges: the part of the bay no plate covers. */
  top: number;
  bottom: number;
  /** Steps since the display cut to this program. */
  n: number;
  /** How far the turn has come (0 to 2); -1 with no turn in hand, 3 once the last one landed. */
  stage: number;
  /** The emergency word in the display's lettering, or "" when it has no letters for it. */
  word: string;
  /** The phases' names in the display's lettering ("" where it has no letters for one). */
  phases: string[];
  /** The reply in hand: its activity over the last samples (0 to 1, newest last), ms since the directive, characters and steps received. */
  flow: number[];
  elapsed: number;
  chars: number;
  rate: number;
  units: number;
};

/** One program of the display: a still part drawn once and a part redrawn every step. `flash` is the flat frame a cut to it holds. */
export type Program = {
  code: string;
  flash?: string;
  still?: (w: number, h: number, top: number, bottom: number) => VectorPath[];
  draw: (shot: Shot) => VectorPath[];
  listing?: boolean;
};

const f1 = (v: number) => Math.round(v * 10) / 10;
const rect = (x: number, y: number, w: number, h: number) => `M${f1(x)} ${f1(y)}H${f1(x + w)}V${f1(y + h)}H${f1(x)}Z`;


const barPlate = (w: number, h: number) =>
  plate(10, 13, [
    [-0.12 * w, 0.4 * h],
    [0.78 * w, -0.3 * h],
    [1.12 * w, 0.6 * h],
    [0.22 * w, 1.3 * h],
  ]);

/** The registers: rows of bars, read off one by one, each marked as it is read. */
const registers: Program = {
  code: "RG-40",
  still: (w, h) => {
    const onto = barPlate(w, h);
    let bars = "";
    let rules = "";
    for (let row = 0; row < 13; row++) {
      rules += outline(onto, [0, row + 0.82, 10, row + 0.82, 10, row + 0.86, 0, row + 0.86]);
      for (let col = 0; col < 10; col++) {
        const x = col + 0.06 + (row & 1 ? 0.4 : 0);
        const long = 0.42 + 0.44 * hash(col * 17 + row * 5);
        bars += outline(onto, [x, row + 0.36, x + long, row + 0.36, x + long, row + 0.7, x, row + 0.7]);
      }
    }
    return [
      { d: rules, fill: C.rule },
      { d: bars, fill: C.orange },
    ];
  },
  draw: ({ w, h, n }) => {
    const onto = barPlate(w, h);
    const read = (n * 1.5) % 190;
    let tags = "";
    let head = "";
    for (let row = 0; row < 13; row++) {
      for (let col = 0; col < 10; col++) {
        const order = hash(col * 31 + row * 7 + 1) * 130;
        if (order > read) continue;
        const x = col + 0.3 + (row & 1 ? 0.4 : 0);
        const tag = outline(onto, [x, row + 0.02, x + 0.52, row + 0.02, x + 0.52, row + 0.3, x, row + 0.3]);
        if (read - order < 1.5) head += tag;
        else tags += tag;
      }
    }
    return [
      { d: tags, fill: C.black, stroke: C.orange, strokeWidth: 1 },
      { d: head, fill: C.green },
    ];
  },
};


/** A viewport lower than this is the telemetry strip: a program draws its ground and movement alone. */
const SCOPE_FULL = 220;

const hexAt = (cx: number, cy: number, r: number, turn = 0) => {
  let d = "";
  for (let k = 0; k < 6; k++) {
    const a = turn + (k * Math.PI) / 3;
    d += `${k ? "L" : "M"}${f1(cx + r * Math.cos(a))} ${f1(cy + r * Math.sin(a))}`;
  }
  return `${d}Z`;
};
const arc = (cx: number, cy: number, r: number, a0: number, a1: number) =>
  `M${f1(cx + r * Math.cos(a0))} ${f1(cy + r * Math.sin(a0))}A${r} ${r} 0 ${a1 - a0 > Math.PI ? 1 : 0} 1 ${f1(cx + r * Math.cos(a1))} ${f1(cy + r * Math.sin(a1))}`;
const circle = (cx: number, cy: number, r: number) => `M${f1(cx - r)} ${f1(cy)}A${r} ${r} 0 1 1 ${f1(cx + r)} ${f1(cy)}A${r} ${r} 0 1 1 ${f1(cx - r)} ${f1(cy)}Z`;

/**
 * The resting reticle: rings turning slowly over a lattice, and at their centre the reply's three
 * phases as cells around Stella's own, lit as far as the last turn came.
 */
const reticle: Program = {
  code: "RN-60",
  still: (w, h, top, bottom) => {
    const cx = w / 2;
    const cy = (top + bottom) / 2;
    const r = 30;
    let lattice = "";
    for (let col = -1; col * r * 1.5 < w + r; col++) for (let row = -1; row * r * 1.732 < h + r; row++) lattice += hexPath(col * r * 1.5, row * r * 1.732 + (col & 1 ? r * 0.866 : 0), r);
    if (bottom - top < SCOPE_FULL) return [{ d: lattice, stroke: "#0E3319", strokeWidth: 1 }];
    const R = Math.min(w * 0.48, (bottom - top) * 0.5);
    let rings = "";
    for (const k of [0.36, 0.5, 0.66, 0.8, 1]) rings += circle(cx, cy, Math.round(R * k));
    const cross = `M0 ${f1(cy)}H${w}M${f1(cx)} ${top}V${bottom}`;
    return [
      { d: lattice, stroke: "#0B2A14", strokeWidth: 1 },
      { d: cross, stroke: "#134A22", strokeWidth: 1 },
      { d: rings, stroke: "#1B6B30", strokeWidth: 1.25 },
    ];
  },
  draw: ({ w, h, top, bottom, n, stage, phases }) => {
    if (bottom - top < SCOPE_FULL) {
      const r = 30;
      const node = Math.floor(n / 18);
      let lit = "";
      for (let k = 0; k < 3; k++) lit += hexPath(Math.floor(hash(node * 3 + k * 11 + 1) * (w / (r * 1.5))) * r * 1.5, Math.floor(hash(node * 5 + k * 7 + 2) * (h / (r * 1.732) + 1)) * r * 1.732, r);
      const x = f1(((n * 6) % (w + 80)) - 40);
      return [
        { d: lit, fill: "#0F3A1C" },
        { d: `M${x} 0V${h}`, stroke: "#1E8A44", strokeWidth: 2 },
      ];
    }
    const cx = w / 2;
    const cy = (top + bottom) / 2;
    const R = Math.min(w * 0.48, (bottom - top) * 0.5);
    const turn = (n * 0.12 * Math.PI) / 180;
    let dashes = "";
    for (let k = 0; k < 24; k++) dashes += arc(cx, cy, R * 0.58, turn + (k * Math.PI) / 12, turn + (k * Math.PI) / 12 + 0.17);
    let ticks = "";
    for (let k = 0; k < 12; k++) {
      const a = -turn / 3 + (k * Math.PI) / 6;
      ticks += `M${f1(cx + R * 0.93 * Math.cos(a))} ${f1(cy + R * 0.93 * Math.sin(a))}L${f1(cx + R * 0.99 * Math.cos(a))} ${f1(cy + R * 0.99 * Math.sin(a))}`;
    }
    const node = Math.floor(n / 18);
    const r = 30;
    const lit = hexPath(Math.floor(hash(node * 3 + 1) * (w / (r * 1.5))) * r * 1.5, Math.floor(hash(node * 5 + 2) * 16) * r * 1.732, r);
    const cell = Math.max(44, R * 0.27);
    const reach = cell * 1.82;
    const sweep = turn * 5;
    const out: VectorPath[] = [
      { d: `M${f1(cx)} ${f1(cy)}L${f1(cx + R * Math.cos(sweep))} ${f1(cy + R * Math.sin(sweep))}`, stroke: "#1E8A44", strokeWidth: 1.5 },
      { d: dashes, stroke: C.green, strokeWidth: 2 },
      { d: ticks, stroke: C.green, strokeWidth: 2 },
      { d: lit, fill: "#0F3A1C" },
    ];
    for (let k = 0; k < 3; k++) {
      const a = -Math.PI / 2 + (k * 2 * Math.PI) / 3;
      const px = cx + reach * Math.cos(a);
      const py = cy + reach * Math.sin(a);
      const done = stage > k;
      const now = stage === k;
      const tone = done ? C.green : C.orange;
      const blink = now && Math.floor(n / 4) % 2 === 0;
      out.push({ d: hexAt(px, py, cell, Math.PI / 6), fill: blink ? C.orange : done ? C.greenDeep : C.orangeDeep, stroke: tone, strokeWidth: 2.5 });
      out.push({ d: hexAt(px, py, cell - 8, Math.PI / 6), stroke: done ? C.greenDim : C.orangeDim, strokeWidth: 1 });
      const ink = blink ? C.black : tone;
      const label = `0${k + 1}`;
      out.push({ d: letters(label, px - advance(20), py - (phases[k] ? 22 : 10), 20), stroke: ink, strokeWidth: 3, cap: "butt" });
      const name = phases[k];
      if (name) {
        const size = Math.min(11, (cell * 1.5) / (name.length * 0.86));
        out.push({ d: letters(name, px - (name.length * advance(size)) / 2 + size * 0.07, py + 8, size), stroke: ink, strokeWidth: 1.6, cap: "butt" });
      }
    }
    out.push({ d: hexAt(cx, cy, cell * 0.74, 0), fill: C.black, stroke: C.orange, strokeWidth: 2.5 });
    out.push({ d: letters("STELLA", cx - 3 * advance(11) + 0.8, cy - 6, 11), stroke: C.amber, strokeWidth: 1.8, cap: "butt" });
    return out;
  },
};

const SCOPE_AXIS = 52;

/**
 * The scope a reply in hand is shown on: two families of curves about a zero line, whose swing is
 * the reply's real activity, a cursor that reads its rate, and counters of the time it has taken
 * and the characters received.
 */
export const ANALYSIS: Program = {
  code: "PS-10",
  flash: C.orange,
  still: (w, _h, top, bottom) => {
    const mid = (top + bottom) / 2;
    const strip = bottom - top < SCOPE_FULL;
    const span = (bottom - top) / 2 - (strip ? 6 : 26);
    if (strip) return [{ d: `M0 ${f1(mid)}H${w}`, stroke: "#12384F", strokeWidth: 1.5 }];
    let up = "";
    let down = "";
    let ticks = "";
    let marks = "";
    for (let k = -10; k <= 10; k++) {
      const y = f1(mid - (k / 10) * span);
      if (k > 0) up += `M${SCOPE_AXIS} ${y}H${w}`;
      else if (k < 0) down += `M${SCOPE_AXIS} ${y}H${w}`;
      ticks += `M${SCOPE_AXIS - 6} ${y}H${SCOPE_AXIS}`;
      const label = k === 0 ? "0" : `${Math.abs(k) * 10}`;
      if (k < 10) marks += letters(label, SCOPE_AXIS - 12 - label.length * advance(8), mid - (k / 10) * span - 4, 8);
    }
    let bars = "";
    for (let k = 1; k < 5; k++) bars += `M${f1(SCOPE_AXIS + ((w - SCOPE_AXIS) * k) / 4.6)} ${top + 34}V${bottom - 10}`;
    return [
      { d: up, stroke: "#0E2F42", strokeWidth: 1 },
      { d: down, stroke: "#3A1D03", strokeWidth: 1 },
      { d: bars, stroke: "#161412", strokeWidth: 3 },
      { d: `M${SCOPE_AXIS} ${top}V${bottom}M0 ${f1(mid)}H${w}`, stroke: C.text, strokeWidth: 1.5 },
      { d: ticks, stroke: C.text, strokeWidth: 1 },
      { d: marks, stroke: C.text, strokeWidth: 1, cap: "butt" },
    ];
  },
  draw: ({ w, top, bottom, n, flow, elapsed, chars, rate }) => {
    const mid = (top + bottom) / 2;
    const strip = bottom - top < SCOPE_FULL;
    const span = (bottom - top) / 2 - (strip ? 6 : 26);
    const axis = strip ? 0 : SCOPE_AXIS;
    const level = flow.length ? Math.max(...flow.slice(-12)) : 0;
    const swing = 0.3 + 0.7 * level;
    const families: [string, string, string][] = [["", "", C.cyan], ["", "", "#60A5FA"], ["", "", C.orange]];
    for (let line = 0; line < (strip ? 5 : 9); line++) {
      const upper = line < 5;
      const base = upper ? 0.16 + line * 0.13 : -0.16 - (line - 5) * 0.16;
      let d = "";
      for (let x = axis; x <= w; x += 12) {
        const u = (x - axis) / (w - axis);
        const sample = flow.length ? (flow[Math.min(flow.length - 1, Math.floor(u * flow.length))] ?? 0) : 0;
        const wave = Math.sin(u * 5.2 + n * 0.11 + line * 0.9) * (0.1 + line * 0.012) + Math.sin(u * 11 - n * 0.07 + line) * 0.05 * (0.4 + sample * 1.6);
        const y = mid - (base * (0.7 + 0.3 * Math.sin(u * 3.1 + line)) + wave * swing * (upper ? 1 : 1.5)) * span;
        d += `${x === axis ? "M" : "L"}${x} ${f1(y)}`;
      }
      families[upper ? (line % 2 ? 1 : 0) : line % 2 ? 2 : 1]![0] += d;
    }
    const cursor = SCOPE_AXIS + (((n * 9) % (w - SCOPE_AXIS - 40)) + 20);
    let dashed = "";
    for (let y = top + 34; y < bottom - 8; y += 9) dashed += `M${cursor} ${y}v5`;
    const tagW = 78;
    const tx = Math.min(cursor - tagW / 2, w - tagW - 6);
    const text = `${pad(Math.min(9999, Math.round(rate)), 4)} CH/S`;
    const out: VectorPath[] = families.map(([d, , stroke]) => ({ d, stroke, strokeWidth: 1.6 }));
    if (strip) return out;
    out.push(
      { d: dashed, stroke: C.amber, strokeWidth: 1.5 },
      { d: rect(tx, mid - 11, tagW, 22), fill: C.black, stroke: C.amber, strokeWidth: 1.5 },
      { d: letters(text, tx + 7, mid - 4, 8), stroke: C.amber, strokeWidth: 1.3, cap: "butt" },
    );
    const counter = (label: string, value: number, x: number, y: number) => {
      const figures = pad(Math.min(99_999_999, value), 8);
      out.push({ d: rect(x - 8, y - 7, 8 * advance(16) + 62, 30), fill: C.black });
      out.push({ d: letters(label, x, y + 4, 8), stroke: C.textWeak, strokeWidth: 1.2, cap: "butt" });
      out.push({ d: letters(figures, x + 50, y, 16), stroke: C.text, strokeWidth: 2.2, cap: "butt" });
    };
    counter("T+ MS", elapsed, w - 8 * advance(16) - 62, top + 12);
    counter("RX CH", chars, w - 8 * advance(16) - 62, bottom - 34);
    return out;
  },
};

let emergency: { w: number; h: number; tiles: Tile[] } | undefined;

/** The emergency wall: red tiles turning up from one corner in perspective, then turning over in a wave. */
export const EMERGENCY: Program = {
  code: "EM-00",
  flash: C.red,
  draw: ({ w, h, n, word }) => {
    if (!emergency || emergency.w !== w || emergency.h !== h) emergency = { w, h, tiles: tileWall(9, 6, 2) };
    const onto = plate(14, 10.4, [
      [-0.3 * w, 0.1 * h],
      [1.02 * w, -0.5 * h],
      [1.3 * w, 0.95 * h],
      [-0.1 * w, 1.4 * h],
    ]);
    const out: VectorPath[] = [];
    const coming = Math.ceil(emergency.tiles.length / 14);
    for (const tile of emergency.tiles) {
      const age = n - Math.floor(tile.rank / coming);
      if (age < 0) continue;
      const beat = age - 14 - tile.rank * 0.12;
      const turning = beat > 0 ? beat % 20 : 9;
      tilePaths(out, onto, tile, age === 0 ? 0.14 : age === 1 || turning < 1 || (turning >= 10 && turning < 11) ? 0.5 : 1, beat <= 0 || turning < 10, word);
    }
    return out;
  },
};

/** The unit board: shown while units are out. */
export const UNITS: Program = { ...registers, flash: C.orange };

/** The display at rest. */
export const REST: Program = reticle;
