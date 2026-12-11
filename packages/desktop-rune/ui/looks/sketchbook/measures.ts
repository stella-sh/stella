import { useSyncExternalStore } from "react";
import { useViewport } from "../../kit/viewport";

export const GRID = 24;
export const BIND_W = 20;
export const HEAD_H = 52;
export const MEASURE = 800;
export const GUTTER = GRID;
const SCROLLBAR_W = 10;

export const marginAt = (w: number): number => (w < 760 ? GRID : w < 1180 ? 96 : Math.min(336, Math.max(240, Math.round(((w - MEASURE) * 0.3) / GRID) * GRID)));

export const usePageMargin = (): number => useViewport(marginAt);

export const hasMargin = (margin: number) => margin > GRID;
export const roomyMargin = (margin: number) => margin >= 240;

export const useNarrowFoot = (): boolean => useViewport((w) => Math.min(MEASURE, w - marginAt(w) - SCROLLBAR_W) < 600);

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
