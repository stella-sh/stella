import { useEffect, useSyncExternalStore } from "react";
import type { FileViewerRect } from "@/features/workspace-display/file-viewer-store";
import { SHELL_TOPBAR_HEIGHT } from "../metrics";

const STAGE_GAP_ABOVE_COMPOSER = 12;
const STAGE_BOTTOM_WITHOUT_COMPOSER = 14;
const FLOAT_MARGIN = 8;
export const FLOAT_MIN_WIDTH = 320;
export const FLOAT_MIN_HEIGHT = 220;
const FLOAT_TOP_GAP = 10;
/** The size a floating viewer first opens at, before the user sizes it themselves (1.2× wider and 1.3× taller than the earlier 760×500). */
const DEFAULT_FLOAT_WIDTH = 912;
const DEFAULT_FLOAT_HEIGHT = 650;

export type Geometry = {
  topbar: number;
  /** The stage's own frame, when a look gives one: its backdrop's top and how far it stands in from the window's left and right edges. */
  cover: number;
  left: number;
  right: number;
  viewportWidth: number;
  viewportHeight: number;
  floor: number;
  composer: { left: number; width: number } | null;
  /** A look's frame is a bay of its own: a floating viewer opens filling it, edge to edge. */
  bay: boolean;
};

/** The shown composer's window rect, with `top` raised to whatever sits above it in the composer area. */
export type ComposerArea = { top: number; left: number; width: number };

let composerArea: ComposerArea | null = null;

export type StageFrame = { top?: number; start?: number; end?: number; bottom?: number; bay?: boolean };
export type StageFrameSource = StageFrame | ((viewportWidth: number, viewportHeight: number) => StageFrame);
let stageFrame: { source: StageFrameSource; rtl: boolean } | null = null;

/** The band of the window the stage's region takes, when a look's top and bottom docks leave it less than all of it. */
let stageBand: { top: number; height: number } | null = null;

const measureGeometry = (): Geometry => {
  const windowHeight = window.innerHeight;
  const viewportWidth = window.innerWidth;
  const frame = stageFrame ? (typeof stageFrame.source === "function" ? stageFrame.source(viewportWidth, windowHeight) : stageFrame.source) : null;
  const start = frame?.start ?? 0;
  const end = frame?.end ?? 0;
  const origin = stageBand?.top ?? 0;
  const viewportHeight = stageBand?.height ?? windowHeight;
  const floor = frame?.bottom !== undefined ? windowHeight - frame.bottom : composerArea ? composerArea.top - STAGE_GAP_ABOVE_COMPOSER : windowHeight - STAGE_BOTTOM_WITHOUT_COMPOSER;
  return {
    topbar: frame?.top !== undefined ? frame.top - origin : SHELL_TOPBAR_HEIGHT,
    cover: frame?.top !== undefined ? frame.top - origin : 0,
    left: stageFrame?.rtl ? end : start,
    right: stageFrame?.rtl ? start : end,
    viewportWidth,
    viewportHeight,
    floor: Math.min(floor - origin, viewportHeight),
    composer: composerArea ? { left: composerArea.left, width: composerArea.width } : null,
    bay: Boolean(frame?.bay),
  };
};

const sameGeometry = (a: Geometry, b: Geometry) =>
  a.topbar === b.topbar &&
  a.cover === b.cover &&
  a.left === b.left &&
  a.right === b.right &&
  a.viewportWidth === b.viewportWidth &&
  a.viewportHeight === b.viewportHeight &&
  a.bay === b.bay &&
  Math.round(a.floor) === Math.round(b.floor) &&
  Math.round(a.composer?.left ?? -1) === Math.round(b.composer?.left ?? -1) &&
  Math.round(a.composer?.width ?? -1) === Math.round(b.composer?.width ?? -1);

let geometry: Geometry | null = null;
const listeners = new Set<() => void>();
const refreshGeometry = () => {
  const next = measureGeometry();
  if (geometry && sameGeometry(geometry, next)) return;
  geometry = next;
  for (const listener of listeners) listener();
};
const subscribeGeometry = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const getGeometry = (): Geometry => {
  if (!geometry) refreshGeometry();
  return geometry!;
};

/** The chat column reports where its composer area is, or `null` when no composer shows. */
export const reportComposerArea = (area: ComposerArea | null): void => {
  const same =
    area === composerArea ||
    (area && composerArea && Math.round(area.top) === Math.round(composerArea.top) && Math.round(area.left) === Math.round(composerArea.left) && Math.round(area.width) === Math.round(composerArea.width));
  if (same) return;
  composerArea = area;
  refreshGeometry();
  for (const listener of composerTopListeners) listener();
};

const composerTopListeners = new Set<() => void>();
const readComposerTop = (): number | null => (composerArea ? Math.round(composerArea.top) : null);
const subscribeComposerTop = (listener: () => void) => {
  composerTopListeners.add(listener);
  return () => {
    composerTopListeners.delete(listener);
  };
};
/** The top edge (window points) of the shown composer area, whatever sits above the composer included; null while no composer shows. */
export const useComposerAreaTop = (): number | null => useSyncExternalStore(subscribeComposerTop, readComposerTop, readComposerTop);

/** The frame a look gives the stage and the viewers (`layout.viewerFrame`); `undefined` puts them back under the top bar, window wide. */
export const reportStageFrame = (source: StageFrameSource | undefined, rtl: boolean): void => {
  stageFrame = source ? { source, rtl } : null;
  refreshGeometry();
};

/** The shell reports where the stage's region stands in the window: its top edge and height (the whole window unless a look docks bands above or below it). */
export const reportStageBand = (top: number, height: number): void => {
  if (stageBand && Math.round(stageBand.top) === Math.round(top) && Math.round(stageBand.height) === Math.round(height)) return;
  stageBand = { top, height };
  refreshGeometry();
};

export const useGeometryTracking = (active: boolean) => {
  useEffect(() => {
    if (!active) return;
    refreshGeometry();
    window.addEventListener("resize", refreshGeometry);
    return () => window.removeEventListener("resize", refreshGeometry);
  }, [active]);
};

export const useGeometry = (): Geometry => useSyncExternalStore(subscribeGeometry, getGeometry, getGeometry);

/** `--workspace-stage-bottom`: the gap under the stage, down to the window's bottom edge. */
export const stageBottom = (geo: Geometry): number => Math.max(0, Math.round(geo.viewportHeight - geo.floor));

export const defaultFloatRect = (geo: Geometry): FileViewerRect => {
  if (geo.bay) return { x: geo.left, y: geo.topbar, width: geo.viewportWidth - geo.left - geo.right, height: Math.round(geo.floor - geo.topbar) };
  const available = geo.floor - geo.topbar - FLOAT_MARGIN * 2;
  const width = Math.min(DEFAULT_FLOAT_WIDTH, Math.max(FLOAT_MIN_WIDTH, (geo.composer?.width ?? 680) * 1.2), geo.viewportWidth - FLOAT_MARGIN * 2);
  const height = Math.max(Math.min(FLOAT_MIN_HEIGHT, available), Math.min(DEFAULT_FLOAT_HEIGHT, available));
  const centre = geo.composer ? geo.composer.left + geo.composer.width / 2 : geo.viewportWidth / 2;
  return {
    x: Math.round(centre - width / 2),
    y: Math.round(geo.topbar + FLOAT_TOP_GAP),
    width: Math.round(width),
    height: Math.round(height),
  };
};

export const clampFloatRect = (rect: FileViewerRect, geo: Geometry): FileViewerRect => {
  const margin = geo.bay ? 0 : FLOAT_MARGIN;
  const minTop = geo.topbar + (geo.bay ? 0 : 2);
  const maxBottom = geo.floor;
  const maxWidth = geo.viewportWidth - margin * 2;
  const maxHeight = Math.max(120, maxBottom - minTop);
  const width = Math.min(Math.max(rect.width, FLOAT_MIN_WIDTH), maxWidth);
  const height = Math.min(Math.max(rect.height, Math.min(FLOAT_MIN_HEIGHT, maxHeight)), maxHeight);
  const x = Math.min(Math.max(rect.x, margin), geo.viewportWidth - margin - width);
  const y = Math.min(Math.max(rect.y, minTop), maxBottom - height);
  return { x: Math.round(x), y: Math.round(Math.max(minTop, y)), width: Math.round(width), height: Math.round(height) };
};
