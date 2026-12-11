import { useSyncExternalStore } from "react";
import { useViewport } from "../../kit/viewport";

/** The page's measures. Everything sits on the dot grid's unit. */
export const GRID = 24;
export const BIND_W = 20;
/** The head of the page, above the rule the writing stops at. */
export const HEAD_H = 52;
/** How wide the writing runs from the margin line, its own gutters included. */
export const MEASURE = 800;
export const GUTTER = GRID;
const SCROLLBAR_W = 10;

/** Where the ruled margin stands in a window this wide; `GRID` means no margin, the writing starts just past the binding. */
export const marginAt = (w: number): number => (w < 760 ? GRID : w < 1180 ? 96 : Math.min(336, Math.max(240, Math.round(((w - MEASURE) * 0.3) / GRID) * GRID)));

export const usePageMargin = (): number => useViewport(marginAt);

export const hasMargin = (margin: number) => margin > GRID;
/** A margin wide enough to write in: the date and the checklist. */
export const roomyMargin = (margin: number) => margin >= 240;

/** Whether the composer has dropped to its narrow form, which it does by its own width. */
export const useNarrowFoot = (): boolean => useViewport((w) => Math.min(MEASURE, w - marginAt(w) - SCROLLBAR_W) < 600);

/** Whether the page has nothing written on it yet. */
let blank = false;
const watchers = new Set<() => void>();
export function setPageBlank(next: boolean) {
  if (blank === next) return;
  blank = next;
  for (const watcher of watchers) watcher();
}
const watch = (watcher: () => void) => {
  watchers.add(watcher);
  return () => {
    watchers.delete(watcher);
  };
};
export const usePageBlank = (): boolean => useSyncExternalStore(watch, () => blank);
