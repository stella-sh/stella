import { fold, starAt } from "./astro";
import { clamp, smooth } from "./colour";
import { DIGITS, FIGURES, STARS } from "./data";

/**
 * The night sky as it stands over the user: the catalogue's bright stars where they really are,
 * a fainter field scattered the way the galaxy scatters it, and the galaxy's own band. The view
 * looks toward the equator (south from the northern hemisphere), with the horizon along the bottom.
 */
const RAD = Math.PI / 180;
const digit = (text: string, at: number) => DIGITS.indexOf(text[at]!);
const pair = (text: string, at: number) => digit(text, at) * 89 + digit(text, at + 1);

const NAMED = STARS.length / 6;
const FAINT = 2300;
const COUNT = NAMED + FAINT;

const ra = new Float32Array(COUNT);
const dec = new Float32Array(COUNT);
const mag = new Float32Array(COUNT);
/** 0 blue-white, 1 white, 2 yellow, 3 orange. */
const hue = new Uint8Array(COUNT);

for (let i = 0; i < NAMED; i++) {
  const at = i * 6;
  ra[i] = (pair(STARS, at) / (89 * 89 - 1)) * Math.PI * 2;
  dec[i] = ((pair(STARS, at + 2) / (89 * 89 - 1)) * 180 - 90) * RAD;
  mag[i] = (digit(STARS, at + 4) / 88) * 6.5 - 1.5;
  const kelvin = 2500 * 12 ** (digit(STARS, at + 5) / 88);
  hue[i] = kelvin > 9000 ? 0 : kelvin > 6200 ? 1 : kelvin > 4700 ? 2 : 3;
}

/** The galaxy's frame against the sky's: its north pole, and where the celestial pole lies along its equator. */
const POLE_RA = 192.85948 * RAD;
const POLE_DEC = 27.12825 * RAD;
const NODE = 122.93192 * RAD;

function fromGalactic(l: number, b: number): [ra: number, dec: number] {
  const d = Math.asin(Math.sin(b) * Math.sin(POLE_DEC) + Math.cos(b) * Math.cos(POLE_DEC) * Math.cos(NODE - l));
  const a = POLE_RA + Math.atan2(Math.cos(b) * Math.sin(NODE - l), Math.sin(b) * Math.cos(POLE_DEC) - Math.cos(b) * Math.sin(POLE_DEC) * Math.cos(NODE - l));
  return [a, d];
}

let seed = 20261202;
const random = () => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 4294967296;
};

for (let i = NAMED; i < COUNT; i++) {
  // Two in five faint stars crowd the galaxy's plane, thickest toward its centre; the rest are spread evenly.
  const inPlane = random() < 0.42;
  const b = inPlane ? (random() + random() + random() - 1.5) * 0.3 : Math.asin(random() * 2 - 1);
  const l = inPlane && random() < 0.4 ? (random() + random() - 1) * 1.3 : random() * Math.PI * 2;
  const [a, d] = fromGalactic(l, b);
  ra[i] = a;
  dec[i] = d;
  // Each magnitude fainter holds about three times as many stars.
  mag[i] = 4.4 + Math.log(1 + random() * 14) / Math.log(3);
  const tint = random();
  hue[i] = tint < 0.2 ? 0 : tint < 0.72 ? 1 : tint < 0.92 ? 2 : 3;
}

export const figures = FIGURES.map(([name, lines]) => {
  const stars: number[] = [];
  for (let at = 0; at < lines.length; at += 2) stars.push(pair(lines, at));
  return { name, stars };
});

export const HUES = ["#b9ccff", "#f3f5ff", "#ffeccb", "#ffc995"];
const SIZES = [4.4, 3.5, 2.8, 2.2, 1.75, 1.4, 1.15, 0.95];

export type View = { w: number; horizon: number; lat: number; lst: number };

/** Where a point of the sky falls in the window, or null when it is out of the picture. */
export function spot(view: View, a: number, d: number): [x: number, y: number, alt: number] | null {
  const at = starAt(a, d, view.lst, view.lat);
  if (at.alt < 0.03) return null;
  const scale = view.horizon / 1.389;
  const x = view.w / 2 + scale * fold(at.az - (view.lat >= 0 ? Math.PI : 0));
  if (x < -8 || x > view.w + 8) return null;
  const y = view.horizon - scale * Math.log(Math.tan(Math.PI / 4 + at.alt / 2));
  return y < -8 ? null : [x, y, at.alt];
}

export type Path = { d: string; stroke: string; strokeWidth: number; cap: "round"; opacity: number };
export type Field = {
  paths: Path[];
  /** The brightest few in view, drawn apart so they can twinkle. */
  bright: { x: number; y: number; size: number; colour: string; glow: number }[];
  /** Catalogue stars in view, for finding the one that was pressed. */
  seen: { index: number; x: number; y: number }[];
};

const dot = (x: number, y: number) => `M${x.toFixed(1)} ${y.toFixed(1)}h.01`;

/** The star field for a view, showing stars down to magnitude `depth`. */
export function field(view: View, depth: number, sparks: number): Field {
  const out: Field = { paths: [], bright: [], seen: [] };
  if (depth < -1.4) return out;
  const cells: string[][] = Array.from({ length: 20 }, () => []);
  const halo: string[] = [];
  for (let i = 0; i < COUNT; i++) {
    // The air near the horizon dims a star by a magnitude or more.
    if (mag[i]! > depth + 0.4) continue;
    const at = spot(view, ra[i]!, dec[i]!);
    if (!at) continue;
    const [x, y, alt] = at;
    const m = mag[i]! + 1.6 * (1 - smooth(0.03, 0.3, alt));
    if (m > depth) continue;
    if (i < NAMED) out.seen.push({ index: i, x, y });
    const size = clamp(Math.floor(m + 1.5), 0, 7);
    if (out.bright.length < sparks && m < 1.9) {
      out.bright.push({ x, y, size: SIZES[size]! + 0.6, colour: HUES[hue[i]!]!, glow: smooth(0, 1.6, depth - m) });
      continue;
    }
    cells[size < 4 ? size * 4 + hue[i]! : 12 + size]!.push(dot(x, y));
    if (m < 1.2) halo.push(dot(x, y));
  }
  cells.forEach((dots, cell) => {
    if (dots.length === 0) return;
    const size = cell < 16 ? cell >> 2 : cell - 12;
    const shown = smooth(0, 1.5, depth - (size - 1));
    if (shown < 0.02) return;
    out.paths.push({ d: dots.join(""), stroke: cell < 16 ? HUES[cell & 3]! : HUES[1]!, strokeWidth: SIZES[size]!, cap: "round", opacity: shown * (1 - size * 0.06) });
  });
  if (halo.length) out.paths.push({ d: halo.join(""), stroke: HUES[0]!, strokeWidth: 11, cap: "round", opacity: 0.1 * smooth(1, 4, depth) });
  return out;
}

/** The galaxy's band as an SVG drawn at a quarter of the window's size: two soft strokes along its equator, swelling toward its centre. */
export function galaxy(view: View): string {
  const q = 0.25;
  const w = Math.ceil(view.w * q);
  const h = Math.ceil(view.horizon * q);
  const scale = view.horizon / 1.389;
  let state = 77_003;
  const chance = () => (state = (state * 1664525 + 1013904223) >>> 0) / 4294967296;
  const at = (l: number, b: number): [number, number] | null => {
    const [a, d] = fromGalactic(l, b);
    const star = starAt(a, d, view.lst, view.lat);
    const turn = fold(star.az - (view.lat >= 0 ? Math.PI : 0));
    return star.alt > -0.2 && Math.abs(turn) < 2.3 ? [(view.w / 2 + scale * turn) * q, (view.horizon - scale * Math.log(Math.tan(Math.PI / 4 + star.alt / 2))) * q] : null;
  };
  let haze = "";
  let knots = "";
  let rift = "";
  for (let deg = 0; deg < 360; deg += 2.5) {
    const centre = Math.cos(deg * RAD * 0.5) ** 2;
    const spread = (4 + 5 * centre) * RAD;
    for (let n = 0; n < 3; n++) {
      const b = (chance() + chance() + chance() - 1.5) * spread;
      const size = chance();
      const light = chance();
      const here = at((deg + chance() * 2.5) * RAD, b);
      if (!here) continue;
      const puff = `<circle cx="${here[0].toFixed(1)}" cy="${here[1].toFixed(1)}" r="`;
      if (n === 0) haze += `${puff}${(7 + 8 * size + 5 * centre).toFixed(1)}" fill-opacity="${(0.04 + 0.065 * centre * light).toFixed(3)}"/>`;
      else knots += `${puff}${(1.6 + 3.6 * size).toFixed(1)}" fill-opacity="${(0.03 + 0.11 * light * (0.35 + centre)).toFixed(3)}"/>`;
    }
    const dusty = deg < 70 || deg > 325 ? 0.5 + 0.5 * chance() : chance() < 0.16 ? 0.7 : 0;
    const dust = dusty ? at((deg + chance()) * RAD, (1.2 + 2.6 * chance() - 1.6 * Math.sin(deg * RAD * 3)) * RAD) : null;
    if (dust) rift += `<circle cx="${dust[0].toFixed(1)}" cy="${dust[1].toFixed(1)}" r="${(1.8 + 3.4 * chance()).toFixed(1)}" fill-opacity="${(0.32 * dusty).toFixed(3)}"/>`;
  }
  const blur = (id: string, by: number) => `<filter id="${id}" filterUnits="userSpaceOnUse" x="-40" y="-40" width="${w + 80}" height="${h + 80}"><feGaussianBlur stdDeviation="${by}"/></filter>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}"><defs>${blur("a", 6.5)}${blur("b", 3.1)}${blur("c", 2.2)}</defs><g filter="url(#a)" fill="#b9c6f5">${haze}</g><g filter="url(#b)" fill="#e2def0">${knots}</g><g filter="url(#c)" fill="#070b18">${rift}</g></svg>`;
}

/** The figure nearest a press, if one of its stars is within reach. */
export function figureNear(seen: Field["seen"], x: number, y: number, reach = 34) {
  let best: { index: number; far: number } | null = null;
  for (const star of seen) {
    const far = Math.hypot(star.x - x, star.y - y);
    if (far < reach && (!best || far < best.far) && figures.some((f) => f.stars.includes(star.index))) best = { index: star.index, far };
  }
  if (!best) return null;
  const from = best.index;
  return figures.find((f) => f.stars.includes(from)) ?? null;
}

/** A figure's lines in the window, each from one star to the next, skipping any that leave the picture. */
export function figureLines(view: View, stars: number[]) {
  const lines: [number, number, number, number][] = [];
  for (let i = 0; i + 1 < stars.length; i += 2) {
    const a = spot(view, ra[stars[i]!]!, dec[stars[i]!]!);
    const b = spot(view, ra[stars[i + 1]!]!, dec[stars[i + 1]!]!);
    if (a && b) lines.push([a[0], a[1], b[0], b[1]]);
  }
  return lines;
}
