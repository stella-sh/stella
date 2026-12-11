/**
 * The console's colours and what each means. Amber is structure and the operator; gold is figures
 * that count; green is rest and Stella; cyan is a reply in hand, and nothing else; red is an alert,
 * and nothing else.
 */
export const C = {
  black: "#050505",
  panel: "#0A0908",
  panelUp: "#120B05",
  well: "#0C0907",
  rule: "#4D2600",
  ruleHot: "#5C2A00",
  ruleDim: "#2C1A0B",
  key: "#6E3808",
  orange: "#FF7A00",
  orangeHot: "#FF8C1A",
  orangeDim: "#9C5312",
  orangeDeep: "#1C0F04",
  green: "#2EE66B",
  greenDim: "#1E8A44",
  greenDeep: "#0B2414",
  cyan: "#38BDF8",
  cyanDim: "#1E5F80",
  cyanDeep: "#071924",
  red: "#FF1728",
  redDim: "#D90416",
  redDeep: "#2B0307",
  maroon: "#8F0410",
  amber: "#FFB000",
  text: "#EFECE6",
  textWeak: "#8A7A68",
} as const;

/** The plates' face, heavy and condensed: names, states and figures. */
export const DISPLAY = "Ops Display";
export const LABEL = DISPLAY;
/** The title cards' face: a black serif, set tight and stacked. */
export const TITLE = "Ops Title";
/** The plates' second language. */
export const KANJI = "Ops Kanji";
/** The log's reading face. */
export const TEXT = "Ops Text";
export const MONO = "IBM Plex Mono";

export const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** A repeatable 0..1 from an integer, so a stepped display shows the same noise for the same frame. */
export function hash(n: number): number {
  let x = (n | 0) * 0x9e3779b1;
  x ^= x >>> 15;
  x = Math.imul(x, 0x85ebca6b);
  x ^= x >>> 13;
  x = Math.imul(x, 0xc2b2ae35);
  x ^= x >>> 16;
  return (x >>> 0) / 4294967296;
}

export const pad = (n: number, width: number, radix = 10) => Math.floor(Math.abs(n)).toString(radix).toUpperCase().padStart(width, "0");

/** A flat-top hexagon's path around (cx, cy). */
export function hexPath(cx: number, cy: number, r: number): string {
  const h = r * 0.8660254;
  const f = (v: number) => Math.round(v * 10) / 10;
  return `M${f(cx - r)} ${f(cy)}L${f(cx - r / 2)} ${f(cy - h)}L${f(cx + r / 2)} ${f(cy - h)}L${f(cx + r)} ${f(cy)}L${f(cx + r / 2)} ${f(cy + h)}L${f(cx - r / 2)} ${f(cy + h)}Z`;
}

/** A band of hazard chevrons `w` wide and `h` tall, pointing up or down, as one path. */
export function chevrons(w: number, h: number, pitch: number, up: boolean, top = 0): string {
  let d = "";
  const t = pitch * 0.34;
  for (let x = -pitch; x < w + pitch; x += pitch) {
    const a = top + (up ? h : 0);
    const b = top + (up ? 0 : h);
    d += `M${x} ${a}L${x + pitch / 2} ${b}L${x + pitch} ${a}L${x + pitch - t} ${a}L${x + pitch / 2} ${b + (up ? t : -t) * 1.3}L${x + t} ${a}Z`;
  }
  return d;
}

/** Diagonal hazard stripes filling `w` by `h`, as one path. */
export function stripes(w: number, h: number, pitch: number, top = 0): string {
  let d = "";
  for (let x = -h; x < w + pitch; x += pitch) d += `M${x} ${top + h}L${x + h} ${top}L${x + h + pitch / 2} ${top}L${x + pitch / 2} ${top + h}Z`;
  return d;
}
