// The pictures in Stella's replies: the SVG tree ui.Svg hands over (rune-controls.js), checked and written out as an SVG
// document for the app's own renderer. The tree comes from the sandbox, so only the elements, attributes and values
// listed here get through: no links, images, styles, scripts or anything that loads.
//
// It also settles colours. A picture is written once and shown on light and dark, so words and lines that would vanish
// against what is behind them are moved until they read; the filled shapes themselves stay as drawn.

export type PictureLook = { dark: boolean; ink: string; soft: string; line: string; ground: string; font: string };

type Art = { svg: string; a: Record<string, string | number>; c: (Art | string)[] };
type Rgb = [number, number, number];
type Matrix = [number, number, number, number, number, number];
type Box = [number, number, number, number];

type Gradient = { round: boolean; fixed: boolean; stops: { at: number; rgb: Rgb; alpha: number }[]; line: Box };
/** Where each line of words was put last time, so a moving picture doesn't make its labels jump. */
export type Places = Map<number, { x: number; y: number; dx: number; dy: number }>;

const KINDS = new Set([
  "g", "path", "circle", "ellipse", "line", "rect", "polygon", "polyline", "text", "tspan", "textPath", "defs", "linearGradient", "radialGradient", "stop", "clipPath", "mask", "use", "symbol", "pattern", "marker", "title", "desc",
  "filter", "feGaussianBlur", "feOffset", "feBlend", "feFlood", "feComposite", "feMerge", "feMergeNode", "feColorMatrix", "feDropShadow", "feTurbulence", "feDisplacementMap",
]);
/** Attributes SVG itself spells in camel case; the rest are presentation attributes, spelled with hyphens. */
const CAMEL = new Set([
  "viewBox", "gradientUnits", "gradientTransform", "spreadMethod", "clipPathUnits", "maskUnits", "maskContentUnits", "patternUnits", "patternTransform", "patternContentUnits", "markerWidth", "markerHeight", "markerUnits", "refX", "refY", "filterUnits",
  "primitiveUnits", "stdDeviation", "baseFrequency", "numOctaves", "textLength", "lengthAdjust", "startOffset", "pathLength", "preserveAspectRatio", "xChannelSelector", "yChannelSelector", "stitchTiles",
]);
const PLAIN = new Set([
  "id", "x", "y", "x1", "y1", "x2", "y2", "cx", "cy", "r", "rx", "ry", "fx", "fy", "fr", "width", "height", "d", "points", "transform", "offset", "dx", "dy", "rotate", "orient", "href", "opacity", "fill", "stroke", "color", "filter", "mask", "in", "in2", "result",
  "operator", "mode", "type", "values", "scale", "seed", "k1", "k2", "k3", "k4",
  "fill-opacity", "fill-rule", "stroke-opacity", "stroke-width", "stroke-linecap", "stroke-linejoin", "stroke-miterlimit", "stroke-dasharray", "stroke-dashoffset", "stop-color", "stop-opacity", "flood-color", "flood-opacity", "clip-path", "clip-rule",
  "text-anchor", "font-size", "font-weight", "font-style", "letter-spacing", "marker-start", "marker-mid", "marker-end", "paint-order",
]);
const NUMBER = /-?(?:\d*\.\d+|\d+)(?:e-?\d+)?/giu;
const PAINTS = new Set(["fill", "stroke", "stop-color", "flood-color", "color"]);
const LIMITS = { nodes: 1500, depth: 40, value: 16384, total: 160_000 };

const NAMED: Record<string, string> = {
  white: "#ffffff", black: "#000000", gray: "#808080", grey: "#808080", silver: "#c0c0c0", lightgray: "#d3d3d3", lightgrey: "#d3d3d3", darkgray: "#a9a9a9", darkgrey: "#a9a9a9", dimgray: "#696969", dimgrey: "#696969", whitesmoke: "#f5f5f5",
  red: "#ff0000", crimson: "#dc143c", orange: "#ffa500", gold: "#ffd700", yellow: "#ffff00", green: "#008000", limegreen: "#32cd32", teal: "#008080", cyan: "#00ffff", skyblue: "#87ceeb", blue: "#0000ff", royalblue: "#4169e1", steelblue: "#4682b4",
  navy: "#000080", purple: "#800080", violet: "#ee82ee", pink: "#ffc0cb", brown: "#a52a2a", tan: "#d2b48c", beige: "#f5f5dc", ivory: "#fffff0",
};

const kebab = (name: string): string => (CAMEL.has(name) ? name : name === "xlinkHref" || name === "xlink:href" ? "href" : name.replace(/[A-Z]/gu, (c) => `-${c.toLowerCase()}`));
const escape = (text: string): string => text.replace(/[&<>"\u0000-\u0008\u000b\u000c\u000e-\u001f]/gu, (c) => (c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === '"' ? "&quot;" : ""));

function rgbOf(value: string): { rgb: Rgb; alpha: number } | null {
  const v = NAMED[value.toLowerCase()] ?? value;
  const hex = /^#([\da-f]{3,8})$/iu.exec(v)?.[1];
  if (hex && hex.length !== 5 && hex.length !== 7) {
    const long = hex.length < 6 ? hex.replace(/./gu, "$&$&") : hex;
    const at = (i: number) => parseInt(long.slice(i, i + 2), 16);
    return { rgb: [at(0), at(2), at(4)], alpha: long.length === 8 ? at(6) / 255 : 1 };
  }
  const rgb = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:[\s,/]+([\d.]+%?))?\s*\)$/iu.exec(v);
  if (rgb) return { rgb: [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])], alpha: rgb[4] ? parseFloat(rgb[4]) / (rgb[4].endsWith("%") ? 100 : 1) : 1 };
  const hsl = /^hsla?\(\s*([\d.]+)(?:deg)?[\s,]+([\d.]+)%[\s,]+([\d.]+)%(?:[\s,/]+([\d.]+%?))?\s*\)$/iu.exec(v);
  if (!hsl) return null;
  const [h, s, l] = [Number(hsl[1]) / 30, Number(hsl[2]) / 100, Number(hsl[3]) / 100];
  const f = (n: number) => 255 * (l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min((n + h) % 12 - 3, 9 - ((n + h) % 12), 1)));
  return { rgb: [f(0), f(8), f(4)], alpha: hsl[4] ? parseFloat(hsl[4]) / (hsl[4].endsWith("%") ? 100 : 1) : 1 };
}

const light = ([r, g, b]: Rgb): number => {
  const on = (n: number) => (n / 255 <= 0.04045 ? n / 255 / 12.92 : ((n / 255 + 0.055) / 1.055) ** 2.4);
  return 0.2126 * on(r) + 0.7152 * on(g) + 0.0722 * on(b);
};
const contrast = (a: Rgb, b: Rgb): number => {
  const [x, y] = [light(a), light(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};
const mix = (a: Rgb, b: Rgb, t: number): Rgb => [0, 1, 2].map((i) => a[i]! + (b[i]! - a[i]!) * t) as Rgb;
const hexOf = (c: Rgb): string => `#${c.map((n) => Math.round(Math.min(255, Math.max(0, n))).toString(16).padStart(2, "0")).join("")}`;
const isGrey = (c: Rgb): boolean => Math.max(...c) - Math.min(...c) < 26;

/** The same colour, moved toward white or black until it stands out from the ground by `need`. */
function readable(color: Rgb, ground: Rgb, need: number): Rgb {
  if (contrast(color, ground) >= need) return color;
  const to: Rgb = light(ground) < 0.3 ? [255, 255, 255] : [16, 20, 30];
  for (let t = 0.1; t < 1; t += 0.1) if (contrast(mix(color, to, t), ground) >= need) return mix(color, to, t);
  return to;
}

const times = (m: Matrix, n: Matrix): Matrix => [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3], m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
function moved(start: Matrix, said: unknown): Matrix {
  let m = start;
  for (const [, name, args] of String(said ?? "").matchAll(/(\w+)\s*\(([^)]*)\)/gu)) {
    const v = (args!.match(/-?[\d.]+/gu) ?? []).map(Number);
    const [a = 0, b, c = 0] = v;
    const r = (a * Math.PI) / 180;
    if (name === "translate") m = times(m, [1, 0, 0, 1, a, b ?? 0]);
    else if (name === "scale") m = times(m, [a, 0, 0, b ?? a, 0, 0]);
    else if (name === "rotate") m = times(times(times(m, [1, 0, 0, 1, b ?? 0, c]), [Math.cos(r), Math.sin(r), -Math.sin(r), Math.cos(r), 0, 0]), [1, 0, 0, 1, -(b ?? 0), -c]);
    else if (name === "matrix" && v.length === 6) m = times(m, v as Matrix);
  }
  return m;
}

const inverse = (m: Matrix): Matrix | null => {
  const d = m[0] * m[3] - m[1] * m[2];
  return Math.abs(d) < 1e-9 ? null : [m[3] / d, -m[1] / d, -m[2] / d, m[0] / d, (m[2] * m[5] - m[3] * m[4]) / d, (m[1] * m[4] - m[0] * m[5]) / d];
};

const n = (value: unknown, or = 0): number => {
  const parsed = parseFloat(String(value));
  return Number.isFinite(parsed) ? parsed : or;
};

type Spot = [number, number];
/** An outline as runs of points, with curves cut up finely enough to tell what lies on it. */
function runsOf(kind: string, a: Record<string, string>): Spot[][] {
  const around = (cx: number, cy: number, rx: number, ry: number): Spot[] => Array.from({ length: 25 }, (_, i): Spot => [cx + rx * Math.cos((i * Math.PI) / 12), cy + ry * Math.sin((i * Math.PI) / 12)]);
  if (kind === "line") return [[[n(a.x1), n(a.y1)], [n(a.x2), n(a.y2)]]];
  if (kind === "rect") {
    const [x, y, r, b] = [n(a.x), n(a.y), n(a.x) + n(a.width), n(a.y) + n(a.height)];
    return [[[x, y], [r, y], [r, b], [x, b], [x, y]]];
  }
  if (kind === "circle" || kind === "ellipse") return [around(n(a.cx), n(a.cy), n(a.r ?? a.rx), n(a.r ?? a.ry))];
  if (kind === "polyline" || kind === "polygon") {
    const v = (a.points?.match(NUMBER) ?? []).map(Number);
    const run = Array.from({ length: Math.floor(v.length / 2) }, (_, i): Spot => [v[i * 2]!, v[i * 2 + 1]!]);
    return [kind === "polygon" && run[0] ? [...run, run[0]] : run];
  }
  if (kind !== "path") return [];
  const runs: Spot[][] = [];
  let run: Spot[] = [], at: Spot = [0, 0], bend: Spot | null = null, total = 0;
  for (const [, letter, rest] of (a.d ?? "").matchAll(/([MLHVCSQTAZ])([^MLHVCSQTAZ]*)/giu)) {
    const up = letter!.toUpperCase(), rel = letter !== up;
    if (up === "Z") { if (run[0]) { run.push(run[0]); at = run[0]; } bend = null; continue; }
    // An arc's two flags may run into the number after them.
    const said = up === "A" ? rest!.replace(/((?:[\s,]*-?[\d.]+){3})[\s,]*([01])[\s,]*([01])[\s,]*(-?[\d.]+)[\s,]*(-?[\d.]+)/gu, "$1 $2 $3 $4 $5 ") : rest!;
    const v = (said.match(NUMBER) ?? []).map(Number), size = ({ M: 2, L: 2, T: 2, H: 1, V: 1, C: 6, S: 4, Q: 4, A: 7 } as Record<string, number>)[up]!;
    for (let i = 0; i + size <= v.length && total < 4000; i += size) {
      const [ox, oy] = rel ? at : [0, 0], from = at, w = v.slice(i, i + size);
      const spot = (k: number): Spot => [w[k]! + ox, w[k + 1]! + oy];
      const to: Spot = up === "H" ? [w[0]! + ox, at[1]] : up === "V" ? [at[0], w[0]! + oy] : spot(size - 2);
      if (up === "M" && i === 0) { run = [to]; runs.push(run); at = to; bend = null; continue; }
      if (!runs.length) runs.push((run = [at]));
      const back: Spot = bend ? [2 * from[0] - bend[0], 2 * from[1] - bend[1]] : from;
      const hull: Spot[] = up === "C" ? [from, spot(0), spot(2), to] : up === "S" ? [from, back, spot(0), to] : up === "Q" ? [from, spot(0), to] : up === "T" ? [from, back, to] : [];
      if (hull.length) {
        bend = hull[hull.length - 2]!;
        for (let s = 1; s <= 8; s++) {
          let level = hull;
          while (level.length > 1) level = level.slice(1).map((q, j): Spot => [level[j]![0] + ((q[0] - level[j]![0]) * s) / 8, level[j]![1] + ((q[1] - level[j]![1]) * s) / 8]);
          run.push(level[0]!);
        }
      } else if (up === "A" && w[0]! > 0 && w[1]! > 0) {
        // Worked out on a circle: squash the y axis, find the centre, step around.
        const r = Math.abs(w[0]!), squash = r / Math.abs(w[1]!), [x1, y1, x2, y2] = [from[0], from[1] * squash, to[0], to[1] * squash];
        const half = Math.hypot(x2 - x1, y2 - y1) / 2 || 1e-6, reach = Math.max(r, half), off = (Math.sqrt(reach * reach - half * half) / (2 * half)) * (w[3] === w[4] ? -1 : 1);
        const cx = (x1 + x2) / 2 - (y2 - y1) * off, cy = (y1 + y2) / 2 + (x2 - x1) * off, start = Math.atan2(y1 - cy, x1 - cx);
        let sweep = Math.atan2(y2 - cy, x2 - cx) - start;
        if (w[4] && sweep < 0) sweep += 2 * Math.PI; else if (!w[4] && sweep > 0) sweep -= 2 * Math.PI;
        for (let s = 1; s <= 12; s++) run.push([cx + reach * Math.cos(start + (sweep * s) / 12), (cy + reach * Math.sin(start + (sweep * s) / 12)) / squash]);
        bend = null;
      } else { run.push(to); bend = null; }
      at = to;
      total += 8;
    }
  }
  return runs;
}

/** Whether a point is inside the outline. */
function within(runs: Spot[][], x: number, y: number): boolean {
  let inside = false;
  for (const run of runs) for (let i = 1; i < run.length; i++) {
    const [ax, ay] = run[i - 1]!, [bx, by] = run[i]!;
    if (ay > y !== by > y && x < ((bx - ax) * (y - ay)) / (by - ay) + ax) inside = !inside;
  }
  return inside;
}

/** Whether a straight line runs through a box. */
function crosses([x1, y1, x2, y2]: Box, [l, t, r, b]: Box): boolean {
  if (Math.max(x1, x2) < l || Math.min(x1, x2) > r || Math.max(y1, y2) < t || Math.min(y1, y2) > b) return false;
  let from = 0, to = 1;
  for (const [p, q] of [[x1 - x2, x1 - l], [x2 - x1, r - x1], [y1 - y2, y1 - t], [y2 - y1, b - y1]] as Spot[]) {
    if (Math.abs(p) < 1e-9) { if (q < 0) return false; continue; }
    if (p < 0) from = Math.max(from, q / p); else to = Math.min(to, q / p);
  }
  return from <= to;
}
export function pictureSvg({ w, h, viewBox, art, least, accent }: Record<string, unknown>, look: PictureLook, places: Places = new Map()): string | null {
  if (typeof w !== "number" || typeof h !== "number" || !(w >= 1 && h >= 1 && w <= 4096 && h <= 4096)) return null;
  if (!Array.isArray(viewBox) || viewBox.length !== 4 || !viewBox.every((v) => typeof v === "number" && Number.isFinite(v))) return null;
  const [vx, vy, vw, vh] = viewBox as Box;
  const smallest = typeof least === "number" && least > 0 && least < 200 ? least : 0;
  const ground = rgbOf(look.ground)?.rgb ?? (look.dark ? [58, 58, 61] : [233, 233, 238]);
  const token: Record<string, string> = { currentcolor: look.ink, text: look.ink, ink: look.ink, "text-secondary": look.soft, soft: look.soft, separator: look.line, line: look.line, accent: typeof accent === "string" && rgbOf(accent) ? accent : look.ink };
  const gradients = new Map<string, Gradient>();
  /** The filled shapes so far, from the back, in the picture's own measure. */
  const painted: { box: Box; runs: Spot[][]; paint: (x: number, y: number) => Rgb; mark: boolean }[] = [];
  const lines: Box[] = [];
  const labels: Box[] = [];
  // A picture drawn much larger than it was written grows more than its words do, so they stay near the text around it.
  const zoom = w / vw, calm = zoom > 1.5 ? (1.5 + (zoom - 1.5) * 0.35) / zoom : 1;
  let count = 0;
  let total = 0;
  let label = 0;

  const attributes = (given: unknown): Record<string, string> => {
    const out: Record<string, string> = {};
    if (typeof given !== "object" || given === null) return out;
    for (const [key, raw] of Object.entries(given)) {
      const name = kebab(key);
      if (!PLAIN.has(name) && !CAMEL.has(name) && name !== "dominant-baseline" && name !== "alignment-baseline") continue;
      if (typeof raw !== "string" && typeof raw !== "number") continue;
      let value = String(raw).trim();
      if (value.length > LIMITS.value || (typeof raw === "number" && !Number.isFinite(raw))) continue;
      if (name === "href" && !/^#[\w.:-]+$/u.test(value)) continue;
      if (/url\(/iu.test(value)) {
        const id = /^url\(\s*["']?#([\w.:-]+)["']?\s*\)$/iu.exec(value)?.[1];
        if (!id) continue;
        value = `url(#${id})`;
      }
      if (PAINTS.has(name)) value = token[value.toLowerCase()] ?? value;
      out[name] = value;
    }
    return out;
  };

  const part = (value: string | undefined, or: number): number => (value === undefined ? or : n(value, or) / (value.endsWith("%") ? 100 : 1));
  const collectGradients = (node: unknown): void => {
    if (typeof node !== "object" || node === null) return;
    const { svg, a: given, c } = node as Art;
    if ((svg === "linearGradient" || svg === "radialGradient") && Array.isArray(c)) {
      const a = attributes(given);
      const stops = c.flatMap((stop) => {
        if (typeof stop !== "object" || stop?.svg !== "stop") return [];
        const s = attributes(stop.a), color = rgbOf(s["stop-color"] ?? "");
        return color ? [{ at: part(s.offset, 0), rgb: color.rgb, alpha: color.alpha * n(s["stop-opacity"], 1) }] : [];
      });
      if (stops.length) gradients.set(a.id ?? "", { round: svg === "radialGradient", fixed: a.gradientUnits === "userSpaceOnUse", stops, line: svg === "radialGradient" ? [part(a.cx, 0.5), part(a.cy, 0.5), part(a.r, 0.5), 0] : [part(a.x1, 0), part(a.y1, 0), part(a.x2, 1), part(a.y2, 0)] });
    } else if (Array.isArray(c)) for (const child of c) collectGradients(child);
  };
  collectGradients(art);

  /** What a fill looks like at each point of a shape, or null where the ground shows through it. */
  const paintOf = (fill: string | undefined, [l, t, r, b]: Box, alpha: number): ((x: number, y: number) => Rgb) | null => {
    const id = /^url\(#(.+)\)$/u.exec(fill ?? "")?.[1];
    if (!id) {
      const flat = fill && fill !== "none" ? rgbOf(fill) : null;
      return flat && flat.alpha * alpha > 0.6 ? () => flat.rgb : null;
    }
    const g = gradients.get(id);
    if (!g || g.stops.some((stop) => stop.alpha * alpha < 0.6)) return null;
    return (x, y) => {
      const [px, py] = g.fixed ? [x, y] : [(x - l) / (r - l || 1), (y - t) / (b - t || 1)], [x1, y1, x2, y2] = g.line;
      const along = g.round ? Math.hypot(px - x1, py - y1) / (x2 || 1) : ((px - x1) * (x2 - x1) + (py - y1) * (y2 - y1)) / ((x2 - x1) ** 2 + (y2 - y1) ** 2 || 1);
      const after = g.stops.findIndex((stop) => stop.at >= along);
      if (after <= 0) return g.stops[after === 0 ? 0 : g.stops.length - 1]!.rgb;
      const [from, to] = [g.stops[after - 1]!, g.stops[after]!];
      return mix(from.rgb, to.rgb, (along - from.at) / (to.at - from.at || 1));
    };
  };
  const behind = (x: number, y: number): { rgb: Rgb; bubble: boolean } => {
    for (let i = painted.length - 1; i >= 0; i--) {
      const { box, runs, paint } = painted[i]!;
      if (x >= box[0] && x <= box[2] && y >= box[1] && y <= box[3] && within(runs, x, y)) return { rgb: paint(x, y), bubble: false };
    }
    return { rgb: ground, bubble: true };
  };
  const settle = (paint: string, x: number, y: number, words: boolean): string => {
    const mine = rgbOf(paint);
    if (!mine || mine.alpha < 0.2) return paint;
    const under = behind(x, y);
    if (words && contrast(mine.rgb, under.rgb) < 3 && isGrey(mine.rgb)) {
      if (under.bubble) return light(mine.rgb) < 0.06 || light(mine.rgb) > 0.8 ? look.ink : look.soft;
      return light(under.rgb) < 0.3 ? "#f3f4f7" : "#1b1e26";
    }
    return hexOf(readable(mine.rgb, under.rgb, words ? 3 : under.bubble ? 1.7 : 1.15)) + (mine.alpha < 0.99 ? Math.round(mine.alpha * 255).toString(16).padStart(2, "0") : "");
  };

  const meets = (a: Box, b: Box, by: number): boolean => a[0] < b[2] - by && a[2] > b[0] + by && a[1] < b[3] - by && a[3] > b[1] + by;
  /** How badly a line of words sits in a place: over other words, over a line, half on something small, out of the frame. */
  const crowding = (box: Box, size: number): number => {
    const near = size * 0.12, core: Box = [box[0] + near, box[1] + near, box[2] - near, box[3] - near];
    let cost = 0;
    for (const other of labels) if (meets(box, other, near)) cost += 6;
    if (lines.some((line) => crosses(line, core))) cost += 2;
    for (const shape of painted) {
      if (!shape.mark || !meets(core, shape.box, 0)) continue;
      const [l, t, r, b] = shape.box;
      if (core[0] >= l && core[2] <= r && core[1] >= t && core[3] <= b) continue;
      const spots: Spot[] = [0, 0.25, 0.5, 0.75, 1].flatMap((f): Spot[] => [core[1], core[3]].map((y): Spot => [core[0] + (core[2] - core[0]) * f, y]));
      const small = l >= core[0] && r <= core[2];
      if (small || spots.some(([x, y]) => within(shape.runs, x, y))) { cost += 1.6; break; }
    }
    return cost;
  };
  /** Where a line of words goes: where it was written, or the nearest place around it that is clear. */
  const place = (box: Box, size: number): Spot => {
    const key = label++, last = places.get(key);
    // Words that stand still stay where they were put while the rest of the picture moves.
    if (last && Math.abs(last.x - box[0]) < 0.01 && Math.abs(last.y - box[1]) < 0.01) return [last.dx, last.dy];
    const fit = (from: number, to: number, start: number, room: number): number => (to - from > room ? 0 : from < start ? start - from : to > start + room ? start + room - to : 0);
    const [ix, iy] = [fit(box[0], box[2], vx + size * 0.3, vw - size * 0.6), fit(box[1], box[3], vy + size * 0.2, vh - size * 0.4)];
    // Words written onto a pill or a button belong to it.
    const [mx, my] = [(box[0] + box[2]) / 2, (box[1] + box[3]) / 2];
    const holder = painted.findLast((shape) => mx >= shape.box[0] && mx <= shape.box[2] && my >= shape.box[1] && my <= shape.box[3] && within(shape.runs, mx, my));
    if (holder?.mark && holder.box[2] - holder.box[0] >= (box[2] - box[0]) * 0.7 && holder.box[3] - holder.box[1] >= (box[3] - box[1]) * 0.9 && !labels.some((other) => meets(box, other, size * 0.12))) return [0, 0];
    let best: Spot = [ix, iy], least = Infinity;
    const tries: Spot[] = [[0, 0], ...[0.35, 0.7, 1.05, 1.4, 2.1].flatMap((s): Spot[] => [[0, s], [0, -s]]), ...[0.6, 1.2, 2].flatMap((s): Spot[] => [[s, 0], [-s, 0]]), ...[0.8, 1.6].flatMap((s): Spot[] => [[s, 0.9], [-s, 0.9], [s, -0.9], [-s, -0.9]])];
    for (const [sx, sy] of tries) {
      const [dx, dy] = [ix + sx * size, iy + sy * size], to: Box = [box[0] + dx, box[1] + dy, box[2] + dx, box[3] + dy];
      if ((sx || sy) && (to[0] < vx || to[1] < vy || to[2] > vx + vw || to[3] > vy + vh)) continue;
      const cost = crowding(to, size) + Math.hypot(sx, sy) * 0.6 + (last ? Math.min(1, Math.hypot(dx - last.dx, dy - last.dy) / size) * 0.8 : 0);
      if (cost < least - 1e-6) [best, least] = [[dx, dy], cost];
    }
    if (places.size < 400) places.set(key, { x: box[0], y: box[1], dx: best[0], dy: best[1] });
    return best;
  };

  const words = (a: Record<string, string>, passed: Record<string, string>, at: Matrix, c: unknown): unknown => {
    let size = n(passed["font-size"], 13) * calm;
    if (size < smallest || passed["font-size"] === undefined || calm < 1) a["font-size"] = String((size = Math.max(size, smallest)));
    const baseline = a["dominant-baseline"] ?? a["alignment-baseline"];
    if (baseline && /middle|central/u.test(baseline)) a.y = String(n(a.y) + size * 0.35);
    else if (baseline && /hanging|text-before/u.test(baseline)) a.y = String(n(a.y) + size * 0.78);
    a["font-family"] = look.font;
    const paint = passed.fill ?? look.ink, back = inverse(at);
    const inner = Array.isArray(c) ? c : [];
    const said = inner.map((child) => (typeof child !== "object" ? String(child) : child?.svg === "tspan" && Array.isArray(child.c) && !["x", "y", "dy"].some((key) => key in (child.a ?? {})) ? child.c.filter((v: unknown) => typeof v !== "object").join("") : null));
    if (!back || !said.length || said.includes(null) || !said.join("").trim()) {
      const [x, y] = [n(a.x), n(a.y) - size * 0.35];
      a.fill = settle(paint, at[0] * x + at[2] * y + at[4], at[1] * x + at[3] * y + at[5], true);
      return c;
    }
    const letter = size * (n(passed["font-weight"]) >= 600 || passed["font-weight"] === "bold" ? 0.565 : 0.53), scale = Math.hypot(at[0], at[1]);
    // A sentence wider than the picture is set on more than one line.
    const most = Math.floor((vw * 0.94) / (letter * scale)), plain = said.join("").replace(/\s+/gu, " ").trim();
    const rows: string[] = [];
    if (plain.length > most && most > 8) for (const word of plain.split(" ")) {
      if (rows.length && `${rows[rows.length - 1]} ${word}`.length <= most) rows[rows.length - 1] += ` ${word}`;
      else rows.push(word);
    }
    const long = (rows.length ? Math.max(...rows.map((row) => row.length)) : plain.length) * letter, anchor = passed["text-anchor"], tall = Math.max(0, rows.length - 1) * size * 1.25;
    const x = n(a.x) + n(a.dx) - (anchor === "middle" ? long / 2 : anchor === "end" ? long : 0), y = n(a.y) + n(a.dy);
    const corners = [[x, y - size * 0.74], [x + long, y - size * 0.74], [x, y + tall + size * 0.2], [x + long, y + tall + size * 0.2]].map(([px, py]): Spot => [at[0] * px! + at[2] * py! + at[4], at[1] * px! + at[3] * py! + at[5]]);
    const xs = corners.map((q) => q[0]), ys = corners.map((q) => q[1]);
    const box: Box = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
    const [dx, dy] = place(box, size * scale);
    if (dx || dy) { a.x = String(n(a.x) + back[0] * dx + back[2] * dy); a.y = String(n(a.y) + back[1] * dx + back[3] * dy); }
    const put: Box = [box[0] + dx, box[1] + dy, box[2] + dx, box[3] + dy];
    labels.push(put);
    const [mx, my] = [(put[0] + put[2]) / 2, (put[1] + put[3]) / 2];
    a.fill = settle(paint, mx, my, true);
    // Words across a line, or half on something else, get a rim of what is behind them, as on a map.
    const under = behind(mx, my).rgb, ink = rgbOf(a.fill)?.rgb ?? under;
    const ends = [behind(put[0] + (put[2] - put[0]) * 0.12, put[1] + (put[3] - put[1]) * 0.5), behind(put[2] - (put[2] - put[0]) * 0.12, put[1] + (put[3] - put[1]) * 0.5)].map((v) => v.rgb);
    if (!a.stroke && (ends.some((v) => contrast(v, ink) < 2.2) || (ends.every((v) => contrast(v, under) < 1.12) && lines.some((line) => crosses(line, put)))))
      Object.assign(a, { stroke: hexOf(under), "stroke-width": String(size * 0.3), "stroke-linejoin": "round", "paint-order": "stroke" });
    return rows.length ? rows.map((row, i) => ({ svg: "tspan", a: { x: a.x ?? "0", ...(i ? { dy: size * 1.25 } : {}) }, c: [row] })) : c;
  };

  /** Shapes first and words after them, so nothing is printed over a label. */
  const write = (node: unknown, m: Matrix, inherited: Record<string, string>, depth: number, aside: boolean, inText: boolean, wording: boolean): string => {
    if (typeof node === "string" || typeof node === "number") return inText ? escape(String(node)) : "";
    if (typeof node !== "object" || node === null || depth > LIMITS.depth || ++count > LIMITS.nodes || total > LIMITS.total) return "";
    const { svg: kind, a: given, c } = node as Art;
    if (typeof kind !== "string" || !KINDS.has(kind) || kind === "title" || kind === "desc") return "";
    const isAside = aside || /^(?:defs|clipPath|mask|pattern|symbol|marker|filter|.*Gradient)$/u.test(kind);
    const isText = inText || kind === "text";
    if (wording ? isAside || (kind !== "g" && !isText) : kind === "text" && !isAside) return "";
    const a = attributes(given);
    const at = moved(m, a.transform);
    const passed = { ...inherited };
    for (const key of ["fill", "stroke", "font-size", "font-weight", "text-anchor", "opacity", "stroke-width"]) if (a[key] !== undefined) passed[key] = a[key]!;
    let kids: unknown = c;
    if (kind === "tspan" && a["font-size"] !== undefined) a["font-size"] = String(Math.max(smallest, n(a["font-size"]) * calm));
    if (kind === "text") kids = words(a, passed, at, c);
    else if (kind === "tspan" && a.fill !== undefined && labels.length) {
      const last = labels[labels.length - 1]!;
      a.fill = settle(a.fill, (last[0] + last[2]) / 2, (last[1] + last[3]) / 2, true);
    } else if (!isAside && !isText && !/^(?:g|use)$/u.test(kind)) {
      const fill = passed.fill, stroke = passed.stroke;
      const runs = runsOf(kind, a).map((run) => run.map(([x, y]): Spot => [at[0] * x + at[2] * y + at[4], at[1] * x + at[3] * y + at[5]]));
      let box: Box = [Infinity, Infinity, -Infinity, -Infinity];
      for (const run of runs) for (const [x, y] of run) box = [Math.min(box[0], x), Math.min(box[1], y), Math.max(box[2], x), Math.max(box[3], y)];
      const open = kind === "line" || kind === "polyline" || fill === "none" || (fill === undefined && Boolean(stroke));
      if (kind !== "line" && fill === undefined) a.fill = stroke ? "none" : look.soft;
      const paint = open ? null : paintOf(a.fill ?? fill, box, n(passed["fill-opacity"] ?? a["fill-opacity"], 1) * n(passed.opacity, 1));
      const wide = box[2] - box[0], high = box[3] - box[1];
      // A square sheet of plain white or black behind everything is a page, and the bubble is the page.
      if (kind === "rect" && !painted.length && !stroke && !n(a.rx ?? a.ry) && wide >= vw * 0.98 && high >= vh * 0.98 && paint && !/^url/u.test(a.fill ?? fill ?? "")) {
        const sheet = paint(0, 0);
        if (isGrey(sheet) && (light(sheet) > 0.85 || light(sheet) < 0.004)) return "";
      }
      if (stroke && open && !/^url/u.test(stroke) && runs[0]?.length) {
        const run = runs[0], middle = run.length === 2 ? ([(run[0]![0] + run[1]![0]) / 2, (run[0]![1] + run[1]![1]) / 2] as Spot) : run[Math.floor(run.length / 2)]!;
        a.stroke = settle(stroke, middle[0], middle[1], false);
      }
      if (paint && box[0] < box[2]) painted.push({ box, runs, paint, mark: wide * high < vw * vh * 0.2 });
      if (stroke && open && lines.length < 1500) for (const run of runs) for (let i = 1; i < run.length; i++) lines.push([...run[i - 1]!, ...run[i]!]);
    }
    delete a["dominant-baseline"];
    delete a["alignment-baseline"];
    const inside = Array.isArray(kids) ? kids.map((child) => write(child, at, passed, depth + 1, isAside, isText || kind === "textPath", wording)).join("") : "";
    if (wording && !inside) return "";
    const said = `<${kind}${Object.entries(a).map(([key, value]) => ` ${key}="${escape(value)}"`).join("")}${inside ? `>${inside}</${kind}>` : "/>"}`;
    total += said.length - inside.length;
    return said;
  };

  const shapes = write(art, [1, 0, 0, 1, 0, 0], {}, 0, false, false, false);
  count = 0;
  const said = write(art, [1, 0, 0, 1, 0, 0], {}, 0, false, false, true);
  if (!(shapes || said) || total > LIMITS.total) return null;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="${vx} ${vy} ${vw} ${vh}">${shapes}${said}</svg>`;
}
