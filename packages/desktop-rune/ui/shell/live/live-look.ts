import { fixed } from "@/theme";

/** Live control is drawn over other apps, light and dark, so it carries its own colours instead of the theme's. */
export const LIVE = {
  surface: fixed.live.surface,
  line: fixed.light(0.12),
  text: fixed.live.ink,
  onText: fixed.live.onInk,
  weak: fixed.light(0.62),
  hover: fixed.light(0.12),
  press: fixed.light(0.2),
  /** Stella's pointer and what she points with. */
  blue: fixed.live.blue,
  ask: fixed.live.ask,
  problem: fixed.live.problem,
  casing: fixed.white,
  shadow: [{ x: 0, y: 1, blur: 2, color: fixed.shade(0.16) }, { x: 0, y: 8, blur: 24, color: fixed.shade(0.22) }],
};

const light = (channel: number) => (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
const SURFACE_LIGHT = 0.007;

/** A colour somebody asked for, lifted toward white until it reads on the dark surface. */
export const readable = (color: string | null): string => {
  if (!color || !/^#[0-9a-f]{6}$/iu.test(color)) return LIVE.text;
  let rgb = [1, 3, 5].map((at) => Number.parseInt(color.slice(at, at + 2), 16) / 255);
  const contrast = () => (0.2126 * light(rgb[0]!) + 0.7152 * light(rgb[1]!) + 0.0722 * light(rgb[2]!) + 0.05) / (SURFACE_LIGHT + 0.05);
  while (contrast() < 5.5) rgb = rgb.map((channel) => channel + (1 - channel) * 0.12);
  return `#${rgb.map((channel) => Math.round(channel * 255).toString(16).padStart(2, "0")).join("")}`;
};
