import { useMemo, useState } from "react";
import type { VectorPath } from "../../rune";
import { leaf, n, oval, rng, smooth, type Point } from "./paint";

/** How far a sheet's drawing reaches past the box it is laid on. */
const MARGIN = 3;

export type Paper = {
  /** The paper's own colour: what its torn edge is made of. */
  tone: string;
  radius: number;
  seed: number;
  /** How far the edge wanders, in points (under 3). */
  rough?: number;
  /** Pigment that pooled along the edge of a wash. */
  pooled?: string;
  /** A thin line painted just inside the edge. */
  line?: string;
  /** A painted band across the top, this tall. */
  band?: { tone: string; tall: number };
  /** A wash rising from the bottom edge. */
  wash?: string;
  /** A brush stroke drawn along the bottom. */
  underline?: string;
  /** A hole punched near the start edge, as in a paper tag. */
  hole?: string;
  /** The hole is at the top instead, as in a slip that hangs. */
  hung?: boolean;
  /** Wood grain drawn along the sheet. */
  grain?: string;
};

/** A rounded rectangle walked as points, each pushed out from the edge by up to `rough`. */
function edgePoints(w: number, h: number, inset: number, radius: number, rough: number, seed: number): Point[] {
  const r = rng(seed);
  const [x0, y0, x1, y1] = [inset, inset, w - inset, h - inset];
  const R = Math.max(0, Math.min(radius, (x1 - x0) / 2, (y1 - y0) / 2));
  const points: Point[] = [];
  const push = (x: number, y: number, nx: number, ny: number, share: number) => {
    const by = rough * share * r();
    points.push([x + nx * by, y + ny * by]);
  };
  const side = (ax: number, ay: number, bx: number, by: number, nx: number, ny: number) => {
    const length = Math.hypot(bx - ax, by - ay);
    const count = Math.max(1, Math.round(length / 15));
    for (let i = 0; i < count; i++) push(ax + ((bx - ax) * (i + 0.5)) / count, ay + ((by - ay) * (i + 0.5)) / count, nx, ny, 1);
  };
  const corner = (cx: number, cy: number, from: number) => {
    const count = R > 9 ? 4 : 2;
    for (let i = 0; i <= count; i++) {
      const a = from + (i / count) * (Math.PI / 2);
      push(cx + Math.cos(a) * R, cy + Math.sin(a) * R, Math.cos(a), Math.sin(a), 0.45);
    }
  };
  corner(x0 + R, y0 + R, Math.PI);
  side(x0 + R, y0, x1 - R, y0, 0, -1);
  corner(x1 - R, y0 + R, -Math.PI / 2);
  side(x1, y0 + R, x1, y1 - R, 1, 0);
  corner(x1 - R, y1 - R, 0);
  side(x1 - R, y1, x0 + R, y1, 0, 1);
  corner(x0 + R, y1 - R, Math.PI / 2);
  side(x0, y1 - R, x0, y0 + R, -1, 0);
  return points;
}

const rounded = (x0: number, y0: number, x1: number, y1: number, R: number) =>
  `M${n(x0 + R)} ${n(y0)}L${n(x1 - R)} ${n(y0)}Q${n(x1)} ${n(y0)} ${n(x1)} ${n(y0 + R)}L${n(x1)} ${n(y1 - R)}Q${n(x1)} ${n(y1)} ${n(x1 - R)} ${n(y1)}L${n(x0 + R)} ${n(y1)}Q${n(x0)} ${n(y1)} ${n(x0)} ${n(y1 - R)}L${n(x0)} ${n(y0 + R)}Q${n(x0)} ${n(y0)} ${n(x0 + R)} ${n(y0)}Z`;

/** A line across from `x0` to `x1` near `y` that wavers by `sway`. */
function waver(r: () => number, x0: number, x1: number, y: number, sway: number, step = 34): Point[] {
  const count = Math.max(2, Math.round((x1 - x0) / step));
  return Array.from({ length: count + 1 }, (_, i) => [x0 + ((x1 - x0) * i) / count, y + (r() - 0.5) * 2 * sway] as Point);
}

function drawSheet(w: number, h: number, p: Paper): VectorPath[] {
  const r = rng(p.seed * 31 + 7);
  const rough = p.rough ?? 1.6;
  const [x0, y0, x1, y1] = [MARGIN, MARGIN, w - MARGIN, h - MARGIN];
  const R = Math.max(0, Math.min(p.radius, (x1 - x0) / 2, (y1 - y0) / 2));
  const outline = smooth(edgePoints(w, h, MARGIN, R, rough, p.seed), true);
  const out: VectorPath[] = [{ d: `${outline}${rounded(x0 + 0.6, y0 + 0.6, x1 - 0.6, y1 - 0.6, Math.max(0, R - 0.6))}`, fill: p.tone, evenOdd: true }];
  if (p.band) {
    const tall = Math.min(p.band.tall, y1 - y0 - 8);
    const lower = waver(r, x0, x1, y0 + tall, 2.2).reverse();
    out.push({ d: `M${n(x0)} ${n(y0 + tall)}L${n(x0)} ${n(y0 + R)}Q${n(x0)} ${n(y0)} ${n(x0 + R)} ${n(y0)}L${n(x1 - R)} ${n(y0)}Q${n(x1)} ${n(y0)} ${n(x1)} ${n(y0 + R)}L${n(x1)} ${n(y0 + tall)}${smooth(lower).replace(/^M/, "L")}Z`, fill: p.band.tone });
  }
  if (p.wash) {
    const rise = Math.min(Math.max(14, (y1 - y0) * 0.42), 120);
    const upper = waver(r, x0, x1, y1 - rise * 0.55, rise * 0.4, 70);
    out.push({ d: `${smooth(upper)}L${n(x1)} ${n(y1 - R)}Q${n(x1)} ${n(y1)} ${n(x1 - R)} ${n(y1)}L${n(x0 + R)} ${n(y1)}Q${n(x0)} ${n(y1)} ${n(x0)} ${n(y1 - R)}Z`, fill: p.wash });
  }
  if (p.pooled) out.push({ d: smooth(edgePoints(w, h, MARGIN + 0.6, R, rough * 0.7, p.seed + 1), true), stroke: p.pooled, strokeWidth: 1.3 });
  if (p.line) out.push({ d: smooth(edgePoints(w, h, MARGIN + 4.5, Math.max(2, R - 4.5), -1.3, p.seed + 2), true), stroke: p.line, strokeWidth: 1 });
  if (p.underline) {
    const [from, to, y] = [x0 + Math.min(20, (x1 - x0) * 0.1), x1 - Math.min(20, (x1 - x0) * 0.1), y1 - 6.5];
    const upper = waver(r, from, to, y, 0.7, 46);
    const lower = upper.map(([x, top], i) => [x, top + 0.5 + 2.1 * Math.sin((i / (upper.length - 1)) * Math.PI) ** 0.5 * (0.7 + r() * 0.5)] as Point).reverse();
    out.push({ d: `${smooth(upper)}${smooth(lower).replace(/^M/, "L")}Z`, fill: p.underline });
  }
  if (p.grain) for (const at of [0.24, 0.5, 0.74]) out.push({ d: smooth(waver(r, x0 + 5, x1 - 5 - r() * 18, y0 + (y1 - y0) * at, 1.4, 30)), stroke: p.grain, strokeWidth: 0.8, cap: "round", opacity: 0.55 });
  if (p.hole) {
    const [hx, hy] = p.hung ? [(x0 + x1) / 2, y0 + 8] : [x0 + 12, (y0 + y1) / 2];
    out.push({ d: oval(hx, hy, 3, 3), fill: p.hole }, { d: oval(hx, hy, 4.4, 4.4), stroke: p.line ?? p.pooled ?? p.hole, strokeWidth: 0.9, opacity: 0.6 });
  }
  return out;
}

/**
 * The hand-made part of a paper surface, laid under its content: the wandering edge the box's own
 * straight one hides behind, and whatever is painted on the sheet. The box keeps its plain fill,
 * so a sheet that has not measured itself yet is still paper.
 */
export function Sheet(p: Paper) {
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  const { tone, radius, seed, rough, pooled, line, wash, underline, hole, hung, grain } = p;
  const [bandTone, bandTall] = [p.band?.tone, p.band?.tall];
  const paths = useMemo(
    () => (size ? drawSheet(size.w, size.h, { tone, radius, seed, rough, pooled, line, wash, underline, hole, hung, grain, band: bandTone ? { tone: bandTone, tall: bandTall ?? 40 } : undefined }) : []),
    [size, tone, radius, seed, rough, pooled, line, wash, underline, hole, hung, grain, bandTone, bandTall],
  );
  return (
    <box absolute={{ left: -MARGIN, top: -MARGIN, right: -MARGIN, bottom: -MARGIN }} inert onSize={(s) => setSize((was) => (was && Math.abs(was.w - s.w) < 0.5 && Math.abs(was.h - s.h) < 0.5 ? was : { w: s.w, h: s.h }))}>
      {size ? <vector viewBox={[size.w, size.h]} paths={paths} w={size.w} h={size.h} absolute={{ left: 0, top: 0 }} inert /> : null}
    </box>
  );
}

export type Ink = { stem: string; leaf: string; bloom: string; heart: string };

/** A pressed sprig, 30 by 30: one of four, each a little different for each `seed`. */
export function sprig(seed: number, ink: Ink): VectorPath[] {
  const r = rng(seed * 13 + 5);
  const kind = seed % 4;
  const out: VectorPath[] = [];
  const stem = (d: string) => out.push({ d, stroke: ink.stem, strokeWidth: 1.1, cap: "round" });
  if (kind === 0) {
    stem("M6 27Q13 18 24 5");
    for (let i = 0; i < 5; i++) {
      const u = 0.18 + i * 0.17;
      const [x, y] = [6 + 18 * u, 27 - 22 * u - 3 * Math.sin(u * 3)];
      out.push({ d: leaf(x, y, 7.5 - i * 0.7, 2.3, i % 2 ? -0.1 : -1.9, 0.5), fill: ink.leaf, opacity: 0.75 + r() * 0.2 });
    }
  } else if (kind === 1) {
    stem("M9 28Q12 20 16 12");
    out.push({ d: leaf(11, 23, 8, 2.6, -2.5, 0.5), fill: ink.leaf, opacity: 0.8 });
    for (let i = 0; i < 6; i++) out.push({ d: leaf(16.5, 10.5, 6.6, 2.5, (i / 6) * Math.PI * 2 + r() * 0.2, 0.8), fill: ink.bloom, opacity: 0.85 });
    out.push({ d: oval(16.5, 10.5, 1.9, 1.9), fill: ink.heart });
  } else if (kind === 2) {
    stem("M5 26Q15 22 26 8");
    stem("M14 21.5Q16 14 15 9");
    for (const [x, y, turn] of [[26, 8, -0.9], [15, 9, -1.7], [20, 15.5, -0.3]] as const) out.push({ d: leaf(x, y, 6.5, 3, turn, 0.6), fill: ink.bloom, opacity: 0.85 }, { d: oval(x + Math.cos(turn) * 2, y + Math.sin(turn) * 2, 0.9, 0.9), fill: ink.heart });
    out.push({ d: leaf(9, 24.5, 7, 2.2, -2.9, 0.5), fill: ink.leaf, opacity: 0.8 });
  } else {
    stem("M15 28Q14 18 15 8");
    for (let i = 0; i < 4; i++) {
      const y = 24 - i * 4.6;
      out.push({ d: leaf(15, y, 8.5 - i * 1.2, 2.4, -0.55, 0.5), fill: ink.leaf, opacity: 0.8 }, { d: leaf(15, y, 8.5 - i * 1.2, 2.4, -2.6, 0.5), fill: ink.leaf, opacity: 0.7 });
    }
    out.push({ d: leaf(15, 8.5, 6, 2.2, -Math.PI / 2, 0.5), fill: ink.leaf, opacity: 0.85 });
  }
  return out;
}

/** The pressed sprig tucked into a corner of one of Stella's replies. */
export function Sprig({ seed, ink }: { seed: number; ink: Ink }) {
  const paths = useMemo(() => sprig(seed, ink), [seed, ink]);
  return <vector viewBox={[30, 30]} paths={paths} w={30} h={30} absolute={{ right: -10, top: -13 }} rotate={((seed % 7) - 3) * 0.06} inert />;
}
