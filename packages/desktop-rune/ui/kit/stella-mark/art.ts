import { polyPath, toPath, type Point } from "@/ui/stella-character/geometry";
import { BLEED, C, ORB_RING, SPARKLE_PATH } from "@/ui/stella-character/shapes";
import { VIEW_SPAN, type Particle, particleLook } from "@/ui/stella-character/rig-model";
import { bounceTransform, type Look } from "./sim";

export type Ink = { stops: readonly (readonly [string, number])[]; eye: string };
export type Rect = { x: number; y: number; w: number; h: number };

/** The rig's whole viewBox, in its units. */
export const VIEW: Rect = { x: -BLEED, y: -BLEED, w: VIEW_SPAN, h: VIEW_SPAN };

const POW10 = [1, 10, 100, 1000, 10000];
const n = (v: number, d = 2) => {
  const p = POW10[d] ?? 10 ** d;
  const r = Math.round(v * p) / p;
  return r === 0 ? "0" : String(r);
};
const ORB_CIRCLE = `<circle cx="${n(C)}" cy="${n(C)}" r="${n(C)}"`;

export const GLOW_STOPS: readonly (readonly [string, number, number])[] = [
  ["#4878db", 0.26, 0],
  ["#00aad8", 0.1, 0.55],
  ["#00aad8", 0, 1],
];

const GLOW_STOPS_SVG = GLOW_STOPS.map(([c, o, off]) => `<stop offset="${off}" stop-color="${c}" stop-opacity="${o}"/>`).join("");
const CORE_AND_GLOW_DEFS =
  `<radialGradient id="k" gradientUnits="userSpaceOnUse" cx="${n(C)}" cy="${n(C)}" r="${n(C * 0.92)}">` +
  `<stop offset="0" stop-color="#fff" stop-opacity="0.26"/><stop offset="0.32" stop-color="#fff" stop-opacity="0.09"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient>` +
  `<radialGradient id="g">${GLOW_STOPS_SVG}</radialGradient>`;

const stopsCache = new WeakMap<readonly (readonly [string, number])[], string>();
function inkStopsSvg(stops: readonly (readonly [string, number])[]): string {
  let s = stopsCache.get(stops);
  if (s === undefined) {
    s = stops.map(([color, offset]) => `<stop offset="${offset}" stop-color="${color}"/>`).join("");
    stopsCache.set(stops, s);
  }
  return s;
}

/** The gradients every drawing of the mark uses, by id: `i` the ink, `k` the core's light, `g` the glow, plus optional shared base path `b`. */
export function defsSvg(ink: Ink, basePath?: string): string {
  const stops = inkStopsSvg(ink.stops);
  return (
    `<linearGradient id="i" gradientUnits="userSpaceOnUse" x1="${n(C)}" y1="${n(C * 1.86)}" x2="${n(C)}" y2="${n(C * 0.14)}">${stops}</linearGradient>` +
    CORE_AND_GLOW_DEFS +
    (basePath ? `<path id="b" d="${basePath}"/>` : "")
  );
}

export type Parts = { glow?: boolean; dots?: boolean; decor?: boolean; body?: boolean; eyes?: boolean };
const ALL: Parts = { glow: true, dots: true, decor: true, body: true, eyes: true };

export const centred = (tx: number, ty: number, s: string) => `translate(${n(tx)} ${n(ty)}) ${s} translate(${n(-C)} ${n(-C)})`;

/** One rigid-body drawing of the shared `<path id="b"/>` from `<defs>`, avoiding repeating the 96-bezier outline per cell. */
export function rigidBodySvg(tx: number, ty: number, rotDeg: number, sx: number, sy: number, alpha = 1): string {
  const ops: string[] = [];
  if (Math.abs(rotDeg) > 1e-4) ops.push(`rotate(${n(rotDeg)})`);
  if (Math.abs(sx - 1) > 1e-5 || Math.abs(sy - 1) > 1e-5) ops.push(`scale(${n(sx, 4)} ${n(sy, 4)})`);
  const t =
    ops.length > 0
      ? centred(tx, ty, ops.join(" "))
      : Math.abs(tx - C) > 1e-4 || Math.abs(ty - C) > 1e-4
        ? `translate(${n(tx - C)} ${n(ty - C)})`
        : "";
  const attr = `${t ? ` transform="${t}"` : ""}${alpha < 0.999 ? ` opacity="${n(alpha, 3)}"` : ""}`;
  return `<g${attr}><use href="#b" fill="url(#i)"/><use href="#b" fill="url(#k)"/></g>`;
}

/**
 * One rotated star cell for `turn` (`reading`) using the shared `<path id="b"/>`: rotates the body
 * by `angleRad` while counter-rotating the vertical aurora gradient so the ink stays upright.
 */
export function turnBodySvg(ink: Ink, angleRad: number, scale: number, id: string = CELL_ID): string {
  const deg = (angleRad * 180) / Math.PI;
  if (Math.abs(deg) < 1e-3 && Math.abs(scale - 1) < 1e-5) {
    return `<g><use href="#b" fill="url(#i)"/><use href="#b" fill="url(#k)"/></g>`;
  }
  const r = C * 0.86;
  const dx = r * Math.sin(angleRad);
  const dy = r * Math.cos(angleRad);
  const stops = inkStopsSvg(ink.stops);
  const tf = centred(C, C, `rotate(${n(deg, 3)}) scale(${n(scale, 4)} ${n(scale, 4)})`);
  return (
    `<defs><linearGradient id="i${id}" gradientUnits="userSpaceOnUse" x1="${n(C + dx)}" y1="${n(C + dy)}" x2="${n(C - dx)}" y2="${n(C - dy)}">${stops}</linearGradient></defs>` +
    `<g transform="${tf}"><use href="#b" fill="url(#i${id})"/><use href="#b" fill="url(#k)"/></g>`
  );
}

/** One radial glow circle centered at `(tx, ty)` with `scale` and `alpha`, drawn in viewBox units. */
export function glowCircleSvg(tx: number, ty: number, scale: number, alpha: number): string {
  return `<circle cx="${n(C)}" cy="${n(C)}" r="${n(C * 1.02)}" fill="url(#g)" opacity="${n(alpha, 3)}" transform="${centred(tx, ty, `scale(${n(scale, 4)})`)}"/>`;
}

/** Placeholder replaced with each unique cell's index in `sheetSvg`/`singleSvg`, so identical cells deduplicate cleanly. */
export const CELL_ID = "__C__";

/** One drawing of the mark (or the `parts` of it) as the rig lays it out, in viewBox units. */
export function lookSvg(look: Look, ink: Ink, id: string = CELL_ID, parts: Parts = ALL, glow = true, baseRing?: readonly Point[]): string {
  const zoom = look.zoom === 1 ? "" : `translate(${n(C)} ${n(C)}) scale(${n(look.zoom, 4)}) translate(${n(-C)} ${n(-C)})`;
  const layer = (slot: number | null, body: string) => {
    if (!body) return "";
    let out = zoom ? `<g transform="${zoom}">${body}</g>` : body;
    const b = slot !== null ? look.bounce?.[slot] : undefined;
    if (b && (b.lift !== 0 || b.sx !== 1 || b.sy !== 1)) {
      const t = bounceTransform(slot!, look.zoom, b);
      out = `<g transform="translate(${n(t.ox)} ${n(t.oy - t.lift)}) scale(${n(t.sx, 4)} ${n(t.sy, 4)}) translate(${n(-t.ox)} ${n(-t.oy)})">${out}</g>`;
    }
    return out;
  };
  let out = "";
  const g = look.glow;
  if (parts.glow && glow && g) {
    out += layer(1, glowCircleSvg(g.tx, g.ty, g.scale, g.alpha));
  }
  if (parts.dots) {
    look.dots.forEach((d, i) => {
      if (d) out += layer(i === 0 ? 0 : 2, `${ORB_CIRCLE} fill="url(#i)" opacity="${n(d.opacity, 3)}" transform="${centred(d.x, d.y, `scale(${n(d.scale, 4)})`)}"/>`);
    });
  }
  if (parts.decor) {
    const ringColor = ink.stops[2]?.[0] ?? "#4878db";
    let decor = ringsSvg(look.rings, ringColor);
    if (look.arc) decor += arcSvg(look.arc, ringColor);
    out += layer(null, decor);
  }
  if (parts.body || parts.eyes) out += layer(1, bodySvg(look, ink, id, parts, baseRing));
  return out;
}

export function ringsSvg(rings: Look["rings"], color: string): string {
  let out = "";
  for (const r of rings) {
    out += `<circle cx="${n(C)}" cy="${n(C)}" r="${n(r.r, 1)}" fill="none" stroke="${color}" stroke-width="${n(r.strokeWidth)}" opacity="${n(r.opacity, 3)}"/>`;
  }
  return out;
}

export function arcSvg(arc: NonNullable<Look["arc"]>, color: string) {
  return (
    `<circle cx="${n(C)}" cy="${n(C)}" r="${n(arc.r, 1)}" fill="none" stroke="${color}" stroke-width="${arc.strokeWidth}" ` +
    `stroke-dasharray="${n(arc.dash[0], 1)} ${n(arc.dash[1], 1)}" stroke-dashoffset="${n(arc.dashOffset, 1)}" stroke-linecap="round" opacity="${n(arc.opacity, 3)}"/>`
  );
}

/** Monochrome SVG body for Rune's native `<icon>` element (`view={VIEW_SPAN}`, `0 0 VIEW_SPAN VIEW_SPAN`), rotated on the GPU via `RotationSlot`. */
export function progressArcIconBody(arc: NonNullable<Look["arc"]>): string {
  const mid = C + BLEED;
  return (
    `<circle cx="${n(mid)}" cy="${n(mid)}" r="${n(arc.r, 1)}" fill="none" stroke="currentColor" stroke-width="${arc.strokeWidth}" ` +
    `stroke-dasharray="${n(arc.dash[0], 1)} ${n(arc.dash[1], 1)}" stroke-linecap="round"/>`
  );
}

const sparkSvg = (x: number, y: number, deg: number, scale: number, opacity: number) =>
  `<path d="${SPARKLE_PATH}" fill="url(#i)" opacity="${n(opacity, 3)}" transform="translate(${n(x, 1)} ${n(y, 1)}) rotate(${n(deg, 1)}) scale(${n(scale)})"/>`;

export function particlesSvg(particles: readonly Particle[]): string {
  let out = "";
  for (const p of particles) {
    const { alpha, size } = particleLook(p);
    out += sparkSvg(p.x, p.y, p.rot, size, alpha);
  }
  return out;
}

function bodySvg(look: Look, ink: Ink, id: string, parts: Parts, baseRing?: readonly Point[]): string {
  const b = look.body;
  const isOrb = look.ring === ORB_RING;
  const isBase = !isOrb && baseRing !== undefined && look.ring === baseRing;
  const d = isOrb || isBase ? "" : toPath(look.ring);
  let inner = "";
  const clip = look.sweep || (parts.eyes && look.eyes);
  if (parts.body) {
    if (isOrb) {
      inner += `${ORB_CIRCLE} fill="url(#i)"/>${ORB_CIRCLE} fill="url(#k)"/>`;
      if (clip) inner += `<clipPath id="c${id}">${ORB_CIRCLE}/></clipPath>`;
    } else if (isBase) {
      inner += `<use href="#b" fill="url(#i)"/><use href="#b" fill="url(#k)"/>`;
      if (clip) inner += `<clipPath id="c${id}"><use href="#b"/></clipPath>`;
    } else {
      inner += `<defs><path id="p${id}" d="${d}"/></defs><use href="#p${id}" fill="url(#i)"/><use href="#p${id}" fill="url(#k)"/>`;
      if (clip) inner += `<clipPath id="c${id}"><use href="#p${id}"/></clipPath>`;
    }
    if (look.sweep) {
      const s = look.sweep;
      inner +=
        `<linearGradient id="s${id}" gradientUnits="userSpaceOnUse" x1="${n(C)}" x2="${n(C)}" y1="${n(s.y1, 1)}" y2="${n(s.y2, 1)}">` +
        `<stop offset="0" stop-color="#fff" stop-opacity="0"/><stop offset="0.5" stop-color="#fff" stop-opacity="0.4"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></linearGradient>` +
        `<g clip-path="url(#c${id})" opacity="${n(s.opacity, 3)}"><rect x="${-BLEED}" y="${-BLEED}" width="${n(VIEW_SPAN)}" height="${n(VIEW_SPAN)}" fill="url(#s${id})"/></g>`;
    }
  } else if (clip) {
    inner += isOrb ? `<clipPath id="c${id}">${ORB_CIRCLE}/></clipPath>` : isBase ? `<clipPath id="c${id}"><use href="#b"/></clipPath>` : `<clipPath id="c${id}"><path d="${d}"/></clipPath>`;
  }
  if (parts.eyes && look.eyes) inner += eyesSvg(look.eyes, ink.eye, `c${id}`);
  if (!inner) return "";
  const transform = centred(b.tx, b.ty, `rotate(${n(b.rot)}) scale(${n(b.sx, 4)} ${n(b.sy, 4)})`);
  return `<g transform="${transform}"${b.alpha < 0.999 ? ` opacity="${n(b.alpha, 3)}"` : ""}>${inner}</g>`;
}

export const eyesInnerSvg = (eyes: readonly (readonly Point[])[], color: string): string => {
  let out = "";
  for (let i = 0; i < eyes.length; i++) out += `<path d="${polyPath(eyes[i]!)}" fill="${color}"/>`;
  return out;
};

export const eyesSvg = (eyes: readonly (readonly Point[])[], color: string, clip?: string, transform?: string) =>
  `<g${clip ? ` clip-path="url(#${clip})"` : ""}${transform ? ` transform="${transform}"` : ""}>${eyesInnerSvg(eyes, color)}</g>`;

/** The bounds of `pts` in viewBox units, widened by `pad`. */
export function boundsOf(sets: Iterable<readonly Point[]>, pad: number): Rect {
  let x0 = Infinity,
    y0 = Infinity,
    x1 = -Infinity,
    y1 = -Infinity;
  for (const pts of sets)
    for (const [x, y] of pts) {
      if (x < x0) x0 = x;
      if (y < y0) y0 = y;
      if (x > x1) x1 = x;
      if (y > y1) y1 = y;
    }
  if (!Number.isFinite(x0)) return { x: C, y: C, w: 1, h: 1 };
  return { x: x0 - pad, y: y0 - pad, w: x1 - x0 + pad * 2, h: y1 - y0 + pad * 2 };
}

export type SheetLayout = {
  cols: number;
  rows: number;
  cellW: number;
  cellH: number;
  clipW: number;
  clipH: number;
  padX: number;
  padY: number;
  pitchX: number;
  pitchY: number;
  w: number;
  h: number;
};

/** The engine rasterizes a vector at twice its size in points, at most this many pixels a side. */
export const MAX_RASTER_SIDE = 4096;

/**
 * A pitch at least `span + gap` points that lands on whole pixels both in the engine's 2x raster
 * and on screen at `dpr`, so every cell of a sheet is sampled the same way.
 */
function pitchFor(span: number, dpr: number): number {
  const min = span + 1.5;
  for (let p = Math.ceil(min * 2) / 2; p < min + 12; p += 0.5) {
    const device = p * dpr;
    if (Math.abs(device - Math.round(device)) < 1e-4) return p;
  }
  return Math.ceil(min);
}

/**
 * Lays out `count` cells of `cellW × cellH` points. Optional `padX`/`padY` reserve transparent
 * travel room around every cell inside a `(cellW + 2*padX) × (cellH + 2*padY)` clip box so a
 * `FlipSlot` can translate a cell by `(±padX, ±padY)` without ever exposing a neighboring cell.
 */
export function layoutSheet(count: number, cellW: number, cellH: number, dpr: number, padX = 0, padY = 0): SheetLayout {
  const clipW = cellW + padX * 2;
  const clipH = cellH + padY * 2;
  const pitchX = pitchFor(clipW, dpr);
  const pitchY = pitchFor(clipH, dpr);
  const maxSide = MAX_RASTER_SIDE / 2;
  const maxCols = Math.max(1, Math.floor(maxSide / pitchX));
  const cols = Math.min(count, maxCols, Math.max(1, Math.ceil(Math.sqrt((count * pitchY) / pitchX))));
  const rows = Math.ceil(count / cols);
  return { cols, rows, cellW, cellH, clipW, clipH, padX, padY, pitchX, pitchY, w: cols * pitchX, h: rows * pitchY };
}

/** Where cell `i`'s clip origin sits in a sheet, in points. */
export const cellAt = (l: SheetLayout, i: number) => ({ x: (i % l.cols) * l.pitchX, y: Math.floor(i / l.cols) * l.pitchY });

/** Cells (each drawn in viewBox units and cropped to `crop`) laid out as one SVG sheet in points. */
export function sheetSvg(cells: readonly string[], layout: SheetLayout, crop: Rect, defs: string): string {
  const view = `${n(crop.x, 3)} ${n(crop.y, 3)} ${n(crop.w, 3)} ${n(crop.h, 3)}`;
  const cellW = n(layout.cellW, 3);
  const cellH = n(layout.cellH, 3);
  const parts = new Array<string>(cells.length);
  for (let i = 0; i < cells.length; i++) {
    const cell = cells[i]!;
    const { x, y } = cellAt(layout, i);
    const resolved = cell.includes(CELL_ID) ? cell.replaceAll(CELL_ID, String(i)) : cell;
    parts[i] = `<svg x="${n(x + layout.padX, 3)}" y="${n(y + layout.padY, 3)}" width="${cellW}" height="${cellH}" viewBox="${view}">${resolved}</svg>`;
  }
  const w = n(layout.w, 3);
  const h = n(layout.h, 3);
  const defsEl = defs ? `<defs>${defs}</defs>` : "";
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${defsEl}${parts.join("")}</svg>`;
}

/** One drawing in an SVG document of its own, sized `w`×`h` points. */
export const singleSvg = (cell: string, crop: Rect, defs: string) => {
  const resolved = cell.includes(CELL_ID) ? cell.replaceAll(CELL_ID, "0") : cell;
  const defsEl = defs ? `<defs>${defs}</defs>` : "";
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${n(crop.x, 3)} ${n(crop.y, 3)} ${n(crop.w, 3)} ${n(crop.h, 3)}">${defsEl}${resolved}</svg>`;
};
