/** Brushes for the garden's painted layers: seeded randomness and the few shapes everything is built from. */

export type Rand = () => number;
export type Point = [number, number];

export function rng(seed: number): Rand {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const between = (r: Rand, lo: number, hi: number) => lo + (hi - lo) * r();
export const pick = <T>(r: Rand, from: readonly T[]): T => from[Math.floor(r() * from.length)]!;
export const n = (v: number) => String(Math.round(v * 10) / 10);

/** A smooth curve through `points` (Catmull-Rom as cubic Béziers). */
export function smooth(points: Point[], closed = false): string {
  const count = points.length;
  if (count < 2) return "";
  const at = (i: number) => (closed ? points[((i % count) + count) % count]! : points[Math.max(0, Math.min(count - 1, i))]!);
  let d = `M${n(points[0]![0])} ${n(points[0]![1])}`;
  const last = closed ? count : count - 1;
  for (let i = 0; i < last; i++) {
    const [p0, p1, p2, p3] = [at(i - 1), at(i), at(i + 1), at(i + 2)];
    d += `C${n(p1[0] + (p2[0] - p0[0]) / 6)} ${n(p1[1] + (p2[1] - p0[1]) / 6)} ${n(p2[0] - (p3[0] - p1[0]) / 6)} ${n(p2[1] - (p3[1] - p1[1]) / 6)} ${n(p2[0])} ${n(p2[1])}`;
  }
  return closed ? `${d}Z` : d;
}

/** A hand-rounded closed shape: an ellipse whose rim wanders by `wobble` of its radius. */
export function blob(r: Rand, cx: number, cy: number, rx: number, ry: number, wobble = 0.16, count = 9): string {
  const points: Point[] = [];
  const turn = r() * Math.PI * 2;
  for (let i = 0; i < count; i++) {
    const a = turn + (i / count) * Math.PI * 2;
    const k = 1 + (r() * 2 - 1) * wobble;
    points.push([cx + Math.cos(a) * rx * k, cy + Math.sin(a) * ry * k]);
  }
  return smooth(points, true);
}

/** A leaf or petal: pointed at both ends, `len` long and `wide` at its belly, from its stem end at (x, y) along `angle`. */
export function leaf(x: number, y: number, len: number, wide: number, angle: number, belly = 0.42): string {
  const [c, s] = [Math.cos(angle), Math.sin(angle)];
  const to = (u: number, v: number) => `${n(x + u * c - v * s)} ${n(y + u * s + v * c)}`;
  return `M${to(0, 0)}C${to(len * belly * 0.5, -wide)} ${to(len * 0.8, -wide * 0.7)} ${to(len, 0)}C${to(len * 0.8, wide * 0.7)} ${to(len * belly * 0.5, wide)} ${to(0, 0)}Z`;
}

/** One loaded brush touch: a soft-ended stroke `len` long and `wide` thick centred on (x, y). */
export function dab(x: number, y: number, len: number, wide: number, angle: number): string {
  const [c, s] = [Math.cos(angle), Math.sin(angle)];
  const to = (u: number, v: number) => `${n(x + u * c - v * s)} ${n(y + u * s + v * c)}`;
  const h = len / 2;
  return `M${to(-h, 0)}C${to(-h * 0.6, -wide)} ${to(h * 0.5, -wide * 0.9)} ${to(h, -wide * 0.1)}C${to(h * 0.6, wide * 0.8)} ${to(-h * 0.4, wide)} ${to(-h, 0)}Z`;
}

/** A branch or stem along `points`, `from` thick at its start and `to` at its tip. */
export function limb(points: Point[], from: number, to: number): string {
  const left: Point[] = [];
  const right: Point[] = [];
  const last = points.length - 1;
  for (let i = 0; i <= last; i++) {
    const a = points[Math.max(0, i - 1)]!;
    const b = points[Math.min(last, i + 1)]!;
    const [dx, dy] = [b[0] - a[0], b[1] - a[1]];
    const len = Math.hypot(dx, dy) || 1;
    const half = (from + (to - from) * (i / last)) / 2;
    left.push([points[i]![0] - (dy / len) * half, points[i]![1] + (dx / len) * half]);
    right.push([points[i]![0] + (dy / len) * half, points[i]![1] - (dx / len) * half]);
  }
  return smooth([...left, ...right.reverse()], true);
}

/** A blade of grass from its foot at (x, base), `tall` high, its tip leaning `lean` to the side. */
export function blade(x: number, base: number, tall: number, lean: number, wide: number): string {
  const [tx, ty] = [x + lean, base - tall];
  const [mx, my] = [x + lean * 0.22, base - tall * 0.58];
  return `M${n(x - wide / 2)} ${n(base)}Q${n(mx - wide * 0.35)} ${n(my)} ${n(tx)} ${n(ty)}Q${n(mx + wide * 0.55)} ${n(my)} ${n(x + wide / 2)} ${n(base)}Z`;
}

/** A ridge line across `width`: slow rolls with a little unevenness, as points left to right. */
export function ridge(r: Rand, width: number, y: number, roll: number, step = 40): Point[] {
  const points: Point[] = [];
  const [p1, p2, p3] = [r() * 6.3, r() * 6.3, r() * 6.3];
  for (let x = -step; x <= width + step; x += step) {
    const u = x / width;
    points.push([x, y + roll * (Math.sin(u * 3.1 + p1) * 0.6 + Math.sin(u * 7.3 + p2) * 0.28 + Math.sin(u * 15 + p3) * 0.12) + (r() - 0.5) * roll * 0.18]);
  }
  return points;
}

/** The ground under a ridge: its line closed down to `floor`. */
export const under = (line: Point[], floor: number) => `${smooth(line)}L${n(line[line.length - 1]![0])} ${n(floor)}L${n(line[0]![0])} ${n(floor)}Z`;

export const path = (d: string, fill: string, opacity?: number) => `<path d="${d}" fill="${fill}"${opacity === undefined ? "" : ` opacity="${n(opacity * 100) === "100" ? 1 : Math.round(opacity * 100) / 100}"`}/>`;

const EDGE = 9;
const FRAY = 5;

/**
 * The filters every painted layer shares: a wandering edge, a dry-brush fray and three softnesses.
 * The two that displace are written at a displacement of 1 and used through `edged` and `frayed`,
 * which scale the drawing around them: resvg before 0.46 squares a displacement's `scale`, and 1
 * is the one value both readings agree on.
 */
export function brushes(seed: number): string {
  return (
    `<filter id="edge" x="-6%" y="-6%" width="112%" height="112%" color-interpolation-filters="sRGB"><feTurbulence type="fractalNoise" baseFrequency="${Math.round(0.022 * EDGE * 1000) / 1000}" numOctaves="2" seed="${seed}"/><feDisplacementMap in="SourceGraphic" scale="1" xChannelSelector="R" yChannelSelector="G"/></filter>` +
    `<filter id="fray" x="-6%" y="-6%" width="112%" height="112%" color-interpolation-filters="sRGB"><feTurbulence type="fractalNoise" baseFrequency="${Math.round(0.09 * FRAY * 1000) / 1000}" numOctaves="2" seed="${seed + 3}"/><feDisplacementMap in="SourceGraphic" scale="1" xChannelSelector="R" yChannelSelector="G"/></filter>` +
    `<filter id="soft" x="-10%" y="-10%" width="120%" height="120%"><feGaussianBlur stdDeviation="1.4"/></filter>` +
    `<filter id="wet" x="-20%" y="-20%" width="140%" height="140%"><feGaussianBlur stdDeviation="5"/></filter>`
  );
}

const displaced = (id: string, by: number, body: string) => `<g transform="scale(${by})"><g filter="url(#${id})"><g transform="scale(${Math.round(1e5 / by) / 1e5})">${body}</g></g></g>`;
/** `body` with the wandering edge of a loaded brush. */
export const edged = (body: string) => displaced("edge", EDGE, body);
/** `body` with the broken edge a half-dry brush leaves. */
export const frayed = (body: string) => displaced("fray", FRAY, body);

/** An ellipse as four curves, for drawings that take a path. */
export const oval = (cx: number, cy: number, rx: number, ry: number) =>
  `M${n(cx - rx)} ${n(cy)}C${n(cx - rx)} ${n(cy - ry * 0.56)} ${n(cx - rx * 0.56)} ${n(cy - ry)} ${n(cx)} ${n(cy - ry)}C${n(cx + rx * 0.56)} ${n(cy - ry)} ${n(cx + rx)} ${n(cy - ry * 0.56)} ${n(cx + rx)} ${n(cy)}C${n(cx + rx)} ${n(cy + ry * 0.56)} ${n(cx + rx * 0.56)} ${n(cy + ry)} ${n(cx)} ${n(cy + ry)}C${n(cx - rx * 0.56)} ${n(cy + ry)} ${n(cx - rx)} ${n(cy + ry * 0.56)} ${n(cx - rx)} ${n(cy)}Z`;

/** The streaks a half-dry brush drags across a wash, as a tiling fill (`url(#drag)`). */
export function dragged(seed: number, light: string): string {
  return (
    `<filter id="drag-f" x="0" y="0" width="100%" height="100%"><feTurbulence type="fractalNoise" baseFrequency=".012 .16" numOctaves="2" seed="${seed}" stitchTiles="stitch"/><feColorMatrix values="0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 2.2 -.95"/><feFlood flood-color="${light}" result="c"/><feComposite in="c" in2="SourceGraphic" operator="in"/></filter>` +
    `<pattern id="drag" width="320" height="200" patternUnits="userSpaceOnUse"><rect width="320" height="200" fill="#fff" filter="url(#drag-f)"/></pattern>`
  );
}

export const svg = (w: number, h: number, defs: string, body: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}"><defs>${defs}</defs>${body}</svg>`;
