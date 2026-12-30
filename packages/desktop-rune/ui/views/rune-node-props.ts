import { oklchToRgb } from "@stella/theme/color";
import type { BoxProps, Cursor, Effect, Loop, Run, Size, TextProps, VectorPath, VectorProps } from "../rune";
import { fixed, hex, replyInk, type Tokens, weight } from "../theme";

// The same token table as rune-psychoscript's default_palette (rune-core/src/tok.rs).
// Never pass unknown strings to the browser's paint properties or generated CSS.
const tone = (l: number, c: number, alpha = 1) => {
  const { r, g, b } = oklchToRgb({ l, c, h: 265 });
  return hex(`rgba(${r * 255},${g * 255},${b * 255},${alpha})`);
};
const LIGHT = {
  bg: tone(0.958, 0.004), card: fixed.white, "card-border": fixed.shade(0.1),
  text: tone(0.225, 0.006), "text-secondary": tone(0.5, 0.01), separator: fixed.shade(0.13),
  hover: tone(0.2, 0.01, 0.07), press: tone(0.2, 0.01, 0.12),
  "control-off": tone(0.2, 0.01, 0.24), "control-track": tone(0.2, 0.01, 0.13), indicator: fixed.white,
};
const DARK: Record<keyof typeof LIGHT, string> = {
  bg: tone(0.185, 0.004), card: tone(0.232, 0.005), "card-border": fixed.light(0.05),
  text: tone(0.955, 0.003), "text-secondary": tone(0.72, 0.008), separator: fixed.light(0.055),
  hover: fixed.light(0.016), press: fixed.light(0.03),
  "control-off": fixed.light(0.085), "control-track": fixed.light(0.05), indicator: tone(0.43, 0.006),
};

export function runeColor(value: unknown, t: Tokens): string | undefined {
  if (typeof value !== "string") return;
  if (/^#(?:[\da-f]{3}|[\da-f]{6}|[\da-f]{8})$/iu.test(value)) return hex(value);
  const colors = t.dark ? DARK : LIGHT;
  if (value === "text-secondary" && t.reply) return replyInk(t, colors[value]);
  return Object.hasOwn(colors, value) ? colors[value as keyof typeof colors] : fixed.clear;
}

type Props = Record<string, unknown>;
const object = (v: unknown): v is Props => typeof v === "object" && v !== null && !Array.isArray(v);
const number = (v: unknown, min = -65536, max = 65536) => typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : undefined;
const choice = <T extends string>(v: unknown, ...options: T[]): T | undefined => options.find((option) => option === v);
const size = (v: unknown): Size | undefined => {
  if (v === "full") return v;
  if (typeof v === "string" && v.length <= 32 && /^(?:\d+(?:\.\d*)?|\.\d+)%$/u.test(v)) {
    const pct = number(parseFloat(v), 0);
    return pct === undefined ? undefined : `${pct}%`;
  }
  return number(v, 0);
};
const cursorNames: Record<string, Cursor> = {
  "not-allowed": "notAllowed", "col-resize": "colResize", "row-resize": "rowResize", "ew-resize": "ewResize",
  "ns-resize": "nsResize", "nwse-resize": "nwseResize", "nesw-resize": "neswResize", "zoom-in": "zoomIn", "zoom-out": "zoomOut",
};
const cursor = (v: unknown): Cursor | undefined => typeof v === "string" && Object.hasOwn(cursorNames, v) ? cursorNames[v]
  : choice(v, "default", "pointer", "text", "grab", "grabbing", "move", "n-resize", "e-resize", "s-resize", "w-resize", "alias", "copy", "crosshair", "cell", "wait");

function presence(v: unknown, exit: boolean): Effect | "none" | undefined {
  if (typeof v !== "string" || v.length > 256) return;
  if (v === "none") return "none";
  const effect: Effect = {};
  for (const part of v.trim().split(/\s+/u)) {
    const [kind, value, bounce] = part.split(":");
    const amount = number(Number(value));
    const offset = (exit ? -1 : 1) * (amount ?? 8);
    switch (kind) {
      case "fade": effect.opacity = number(amount, 0, 1) ?? 0; break;
      case "scale": effect.scale = number(amount, 0, 32) ?? 0.95; break;
      case "blur": effect.blur = number(amount, 0, 64) ?? 1.5; break;
      case "slide-up": effect.y = offset; break;
      case "slide-down": effect.y = -offset; break;
      case "slide-left": effect.x = offset; break;
      case "slide-right": effect.x = -offset; break;
      case "spring":
        effect.dur = number(amount, 0, 10);
        effect.bounce = number(Number(bounce), -0.99, 0.99) ?? 0;
        break;
      default: return;
    }
  }
  return effect;
}

function loop(v: unknown): Loop | undefined {
  if (typeof v !== "string" || v.length > 128) return;
  const [kind, seconds, a, b] = v.split(":");
  const period = number(Number(seconds), 0, 3600);
  if (!period) return;
  const common = { period, essential: v.endsWith(":essential") };
  if (kind === "spin") return { kind: "rotation", ...common };
  if (kind === "blink") return { kind: "opacity", low: number(Number(a), 0, 1), ...common };
  if (kind === "slide") return { kind: "slide", to: [number(Number(a)) ?? 0, number(Number(b)) ?? 0], ...common };
}

const NUMBERS = ["minW", "maxW", "minH", "maxH", "grow", "pad", "px", "py", "pt", "pr", "pb", "pl", "gap", "borderWidth", "radius"] as const;
const FLAGS = ["center", "shrink", "hoverGroup", "focusable", "selected", "disabled", "raise", "scrollY", "scrollX", "stickBottom"] as const;

// The tree comes from a sandbox, not a trusted React component. Copy only known
// fields of the right type, including for nested objects, gradients and runs.
export function runeBox(p: Props, t: Tokens, still: boolean): BoxProps {
  const out: BoxProps = { noLook: true };
  for (const k of NUMBERS) if (typeof p[k] === "number") out[k] = number(p[k], 0);
  for (const k of FLAGS) if (p[k] === true) out[k] = true;
  if (p.runeTag === "spacer") out.grow ??= 1;
  if (p.maxW === "full") out.maxW = "full";
  if (p.w !== undefined) out.w = size(p.w);
  if (p.h !== undefined) out.h = size(p.h);
  if (p.m !== undefined || p.mx !== undefined) out.mx = number(p.mx) ?? number(p.m);
  if (p.m !== undefined || p.my !== undefined) out.my = number(p.my) ?? number(p.m);
  for (const k of ["mt", "mr", "mb", "ml"] as const) if (typeof p[k] === "number") out[k] = number(p[k]);
  if (p.align) out.align = choice(p.align, "start", "center", "end", "stretch");
  if (p.justify) out.justify = choice(p.justify, "start", "center", "end", "between");
  if (p.wrap === true && p.runeTag !== "text" && p.runeTag !== "rich") out.wrap = true;
  if (p.cols) out.columns = Math.floor(number(p.cols, 1, 256) ?? 1);
  if (p.aspect) out.aspect = number(p.aspect, 0.001);
  if (p.dir) out.dir = choice(p.dir, "ltr", "rtl");
  if (object(p.pin)) out.absolute = { left: number(p.pin.left), right: number(p.pin.right), top: number(p.pin.top), bottom: number(p.pin.bottom) };
  if (Array.isArray(p.corners)) {
    const [a, b, c, d] = p.corners;
    out.corners = [number(a, 0) ?? 0, number(b, 0) ?? 0, number(c, 0) ?? 0, number(d, 0) ?? 0];
  }
  if (p.clip === true) out.clip = out.radius ?? 0;
  else if (typeof p.clip === "number") out.clip = number(p.clip, 0);
  if (p.opacity !== undefined) out.opacity = number(p.opacity, 0, 1);
  if (object(p.origin)) out.origin = [number(p.origin.x) ?? 0.5, number(p.origin.y) ?? 0.5];
  if (object(p.offset)) { out.x = number(p.offset.x); out.y = number(p.offset.y); }
  if (p.rotate) out.rotate = (number(p.rotate) ?? 0) * Math.PI / 180;
  if (p.scale !== undefined) out.scale = number(p.scale, 0, 32);
  if (p.pressScale) out.pressScale = number(p.pressScale, 0.01, 32);
  if (p.cursor) out.cursor = cursor(p.cursor);
  if (typeof p.role === "string" && /^[a-z-]{1,32}$/u.test(p.role)) out.role = p.role;
  if (typeof p.label === "string") out.label = p.label;
  if (p.revealOnHover === true) out.hoverOpacity = [0, 1];
  if (p.hoverGroupColor) out.hoverColor = runeColor(p.hoverGroupColor, t);
  for (const k of ["fill", "border", "hover", "press"] as const) if (p[k]) out[k] = runeColor(p[k], t);
  if (out.borderWidth !== undefined) out.border ??= runeColor("separator", t);
  if (p.shadow === "raised" || p.shadow === "sm") out.shadows = t.shadow.sm;
  if (p.shadow === "floating" || p.shadow === "md") out.shadows = t.shadow.md;
  if (p.shadow === "overlay" || p.shadow === "lg") out.shadows = t.shadow.lg;
  if (p.outline || p.outlineWidth !== undefined) {
    const ring = { color: runeColor(p.outline, t) ?? (t.dark ? DARK.separator : LIGHT.separator), spread: number(p.outlineWidth, 0) ?? 1 };
    out.shadows = [ring, ...(out.shadows ?? [])];
  }
  const colors = p.gradient;
  if (Array.isArray(colors) && colors.length >= 2 && colors.length <= 16) {
    const stops = colors.map((color, i): [number, string] => [i / (colors.length - 1), runeColor(color, t) ?? fixed.clear]);
    const radius = number(p.radial, 0);
    if (radius) out.radial = { center: [number(p.cx) ?? 0.5, number(p.cy) ?? 0.5], radius, stops };
    else out.gradient = { angle: number(p.angle) ?? 180, stops };
  }
  if (!still) {
    if (p.enter) out.enter = presence(p.enter, false);
    if (p.exit) out.exit = presence(p.exit, true);
    if (p.loop) out.loop = loop(p.loop);
    if (p.layout === true) out.layout = 0.3;
    const bounce = p.bounce === true ? 0.3 : number(p.bounce, 0, 0.99);
    const dur = p.hoverTransition === "instant" ? 0 : number(p.hoverTransition, 0, 60);
    if (bounce !== undefined || dur !== undefined) out.motion = { dur: dur ?? 0.5, bounce: bounce ?? 0 };
  }
  return out;
}

const fontWeight = (v: unknown) => {
  const key = choice(v, "regular", "medium", "semibold", "bold");
  return key ? weight[key] : number(v, 1, 1000);
};

export function runeText(p: Props, t: Tokens): TextProps & { color: string } {
  const maxLines = number(p.maxLines, 0);
  return {
    size: number(p.size, 1, 512), weight: fontWeight(p.weight), lineHeight: number(p.lineHeight, 0), tracking: number(p.tracking),
    color: runeColor(p.color, t) ?? (t.dark ? DARK.text : LIGHT.text), mono: p.mono === true, features: p.tabular === true ? "'tnum' 1" : undefined,
    nowrap: p.noWrap === true || p.wrap === false, wrapAnywhere: p.noWrap !== true && p.wrap !== false,
    truncate: p.fadeOut === true ? "fade" : p.truncate === true,
    textAlign: choice(p.textAlign, "start", "center", "end"), selectable: p.selectable === true,
    maxLines: maxLines ? Math.floor(maxLines) : undefined,
  };
}

export function runeSpans(items: unknown, t: Tokens, ink: string): Run[] {
  const spans: Run[] = [];
  if (!Array.isArray(items)) return spans;
  for (const item of items) {
    const text = object(item) ? item.text : item;
    if (typeof text !== "string" && typeof text !== "number") continue;
    const run: Run = { t: String(text) };
    if (object(item)) {
      run.w = fontWeight(item.weight) ?? (item.bold === true ? weight.bold : undefined);
      run.s = number(item.size, 1, 512);
      run.c = runeColor(item.color, t);
      if (item.mono === true) run.m = true;
      if (item.italic === true) run.i = true;
      if (item.strike === true || typeof item.strike === "string") run.st = true;
      if (item.underline) run.u = runeColor(item.underline, t) ?? run.c ?? ink;
    }
    spans.push(run);
  }
  return spans;
}

const dimension = (v: unknown): v is number => typeof v === "number" && v >= 1 && v <= 4096;
const pathPaint = (v: unknown): v is string => typeof v === "string" && /^#[\da-fA-F]{6}(?:[\da-fA-F]{2})?$/u.test(v);

// The browser's typed vector primitive interpolates path fields into SVG.
// Only a bounded, closed alphabet of path data and hex paint may reach it.
// Reconstruct each path from primitives here even if the VM checked its props.
export function runeVector({ w, h, viewBox, paths }: Props): Pick<VectorProps, "w" | "h" | "viewBox" | "paths"> | undefined {
  if (!dimension(w) || !dimension(h) || !Array.isArray(paths) || !paths.length || paths.length > 128) return;
  const view = viewBox ?? [0, 0, w, h];
  if (!Array.isArray(view) || view.length !== 4 || view[0] !== 0 || view[1] !== 0 || !dimension(view[2]) || !dimension(view[3])) return;
  let budget = 32768;
  const safe: VectorPath[] = [];
  for (const item of paths) {
    if (!object(item)) return;
    const { d, fill, stroke, strokeWidth } = item;
    if (typeof d !== "string" || !d || d.length > 8192 || d.length > budget) return;
    budget -= d.length;
    if (!/^[ \t\r\n]*[Mm][MmLlHhVvCcSsQqTtAaZz0-9 \t\r\n,.+-]+$/u.test(d)) return;
    for (const [value] of d.matchAll(/\d+(?:\.\d*)?|\.\d+/gu)) if (Number(value) > 65536) return;
    if (fill === undefined && stroke === undefined) return;
    if (fill !== undefined && !pathPaint(fill)) return;
    if (stroke !== undefined && !pathPaint(stroke)) return;
    if (strokeWidth !== undefined && !(typeof strokeWidth === "number" && strokeWidth > 0 && strokeWidth <= 512)) return;
    safe.push({ d, fill, stroke, strokeWidth });
  }
  return { w, h, viewBox: [view[2], view[3]], paths: safe };
}
