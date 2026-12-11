import { parseColor } from "@stella/theme";
import { mix } from "./color";
import { derive, type Tokens } from "./tokens";

const channel = (v: number) => {
  const s = v / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
};

/** WCAG contrast of two opaque colours; 0 when either can't be measured (see-through or unparsable). */
export function contrastOf(a: string, b: string): number {
  const x = parseColor(a);
  const y = parseColor(b);
  if (!x || !y || x.a < 1 || y.a < 1) return 0;
  const lum = (c: { r: number; g: number; b: number }) => 0.2126 * channel(c.r) + 0.7152 * channel(c.g) + 0.0722 * channel(c.b);
  const [hi, lo] = [lum(x), lum(y)].sort((p, q) => q - p) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/**
 * `ink` where it reads on `over` at `min`:1 (WCAG AA for small text is 4.5), else moved toward
 * `toward` just far enough that it does: a theme's weakest grey stays as it is where it already
 * reads and darkens (or lightens) only where it doesn't. `ink` as it is when it can't be measured.
 */
export function readableInk(ink: string, over: string, toward: string, min = 4.5): string {
  const now = contrastOf(ink, over);
  if (now === 0 || now >= min) return ink;
  for (let pct = 96; pct > 0; pct -= 4) {
    const next = mix(ink, pct, toward);
    if (contrastOf(next, over) >= min) return next;
  }
  return toward;
}

/** A fill that `text` reads on at `min`:1: `fill` itself, or it deepened (or lightened) away from the text just enough. */
export function readableFill(fill: string, text: string, min = 4.5): string {
  const away = contrastOf(text, "#000000") >= contrastOf(text, "#ffffff") ? "#000000" : "#ffffff";
  return readableInk(fill, text, away, min);
}

/** A text field's placeholder that reads on the page (5:1 over the background, so it still clears 4.5 over a field's lighter or darker fill). */
export const readablePlaceholder = (t: Tokens): string =>
  derive(t, "readable-placeholder", (t) => readableInk(t.c.textWeaker, t.c.background, t.c.textStrong, 5));

/** Small secondary text (a lead line, a legal sentence, a caps divider) that reads on the page. */
export const readableMuted = (t: Tokens, ink: string): string => readableInk(ink, t.c.background, t.c.textStrong, 4.6);
