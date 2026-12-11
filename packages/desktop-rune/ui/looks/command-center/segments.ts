import type { Map } from "./project";

/** Which of a seven-segment digit's bars are lit, in the order top, top-right, bottom-right, bottom, bottom-left, top-left, middle. */
const SEGMENTS: Record<string, number> = { "0": 0b0111111, "1": 0b0000110, "2": 0b1011011, "3": 0b1001111, "4": 0b1100110, "5": 0b1101101, "6": 0b1111101, "7": 0b0000111, "8": 0b1111111, "9": 0b1101111 };
const DW = 26;
const DH = 46;
const BAR = 5;

function digitPath(bits: number, ox: number, map?: Map): string {
  const lean = (px: number, py: number) => {
    const x = ox + px + (DH - py) * 0.16;
    const [sx, sy] = map ? map(x, py) : [x, py];
    return `${Math.round(sx * 10) / 10} ${Math.round(sy * 10) / 10}`;
  };
  const flat = (py: number) => `M${lean(BAR * 0.7, py)}L${lean(BAR * 1.2, py - BAR / 2)}L${lean(DW - BAR * 1.2, py - BAR / 2)}L${lean(DW - BAR * 0.7, py)}L${lean(DW - BAR * 1.2, py + BAR / 2)}L${lean(BAR * 1.2, py + BAR / 2)}Z`;
  const tall = (px: number, y0: number, y1: number) => `M${lean(px, y0 + BAR * 0.2)}L${lean(px + BAR / 2, y0 + BAR * 0.7)}L${lean(px + BAR / 2, y1 - BAR * 0.7)}L${lean(px, y1 - BAR * 0.2)}L${lean(px - BAR / 2, y1 - BAR * 0.7)}L${lean(px - BAR / 2, y0 + BAR * 0.7)}Z`;
  const mid = DH / 2;
  const parts = [flat(BAR / 2), tall(DW - BAR / 2, BAR / 2, mid), tall(DW - BAR / 2, mid, DH - BAR / 2), flat(DH - BAR / 2), tall(BAR / 2, mid, DH - BAR / 2), tall(BAR / 2, BAR / 2, mid), flat(mid)];
  let d = "";
  for (let i = 0; i < 7; i++) if (bits & (1 << i)) d += parts[i];
  if (bits & 128) d += `M${lean(-10, DH * 0.3 - 2.5)}L${lean(-5, DH * 0.3 - 2.5)}L${lean(-5, DH * 0.3 + 2.5)}L${lean(-10, DH * 0.3 + 2.5)}ZM${lean(-10, DH * 0.7 - 2.5)}L${lean(-5, DH * 0.7 - 2.5)}L${lean(-5, DH * 0.7 + 2.5)}L${lean(-10, DH * 0.7 + 2.5)}Z`;
  return d;
}

export const CLOCK_VIEW: [number, number] = [6 * DW + 5 * 5 + 2 * 12 + 10, DH];

/** Six digits in three pairs with colons between; `bits` overrides the digits with raw segments (a display finding itself), `map` carries the face onto a plate. */
export function clockPath(digits: string, colons: boolean, bits?: (i: number) => number, map?: Map): string {
  let d = "";
  let ox = 0;
  for (let i = 0; i < 6; i++) {
    d += digitPath((bits ? bits(i) & 127 : (SEGMENTS[digits[i]!] ?? 0)) | (colons && i % 2 === 0 && i > 0 ? 128 : 0), ox, map);
    ox += DW + 5 + (i % 2 === 1 ? 12 : 0);
  }
  return d;
}
