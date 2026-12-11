import { useViewport } from "../../kit/viewport";
import { SHELL_TOPBAR_HEIGHT } from "../../shell/metrics";
import { clamp } from "./palette";

/**
 * The console's grid. A command header across the top and a function-key deck across the foot,
 * each closed by a double rule; between them the transmission log and, taking three sevenths of
 * the window, the display bay, parted by a bulkhead. A window too narrow for the bay keeps its
 * instruments as a telemetry strip under the header.
 */
export const STRIP = SHELL_TOPBAR_HEIGHT;
/** The double rule's lower part under the header: a gap and a muted line. */
export const SEAM = 4;
export const HEAD = 36;
export const DECK = 48;
/** The rule above the deck: a muted line, a gap, the accent. */
export const DECK_RULE = 5;
export const BULKHEAD = 6;
export const TELEMETRY = 72;
export const INSET = 16;

const snap = (v: number) => Math.round(v / 4) * 4;

/** The display bay's width in a window `w` wide: 0 once the log needs the room. */
export const bayColumn = (w: number) => (w >= 1100 ? snap(clamp((w * 3) / 7, 480, 680)) : 0);
/** The telemetry strip's height: the bay's stand-in when there is no bay. */
export const telemetry = (w: number, h: number) => (w >= 1100 || h < 520 ? 0 : TELEMETRY);
/** Where the deck's content begins under the header. */
export const deckTop = (w: number, h: number) => STRIP + SEAM + telemetry(w, h);

/** The window, the bay and the telemetry strip as they stand in it. */
export function useColumns(): { w: number; h: number; bay: number; strip: number } {
  const w = useViewport((width) => width);
  const h = useViewport((_, height) => height);
  return { w, h, bay: bayColumn(w), strip: telemetry(w, h) };
}
