import { useViewport } from "../../kit/viewport";
import { SHELL_TOPBAR_HEIGHT } from "../../shell/metrics";
import { clamp } from "./palette";

export const STRIP = SHELL_TOPBAR_HEIGHT;
export const SEAM = 4;
export const HEAD = 36;
export const DECK = 48;
export const DECK_RULE = 5;
export const BULKHEAD = 6;
export const TELEMETRY = 72;
export const INSET = 16;

const snap = (v: number) => Math.round(v / 4) * 4;

export const bayColumn = (w: number) => (w >= 1100 ? snap(clamp((w * 3) / 7, 480, 680)) : 0);
export const telemetry = (w: number, h: number) => (w >= 1100 || h < 520 ? 0 : TELEMETRY);
export const deckTop = (w: number, h: number) => STRIP + SEAM + telemetry(w, h);

export function useColumns(): { w: number; h: number; bay: number; strip: number } {
  const w = useViewport((width) => width);
  const h = useViewport((_, height) => height);
  return { w, h, bay: bayColumn(w), strip: telemetry(w, h) };
}
