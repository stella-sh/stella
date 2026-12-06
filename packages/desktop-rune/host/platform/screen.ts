// screen: Electron's API is synchronous, the engine's is not, so displays and the cursor are
// cached and refreshed from the engine (at boot, on display events, and after each read).

import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveRuntimeStatePath } from "@stella/node-shared/home/stella-paths";
import { engine, onEngine, type EngineDisplay } from "./engine";
import { attachHostScopeToEmitter, runAsKernel } from "../kernel/host-scope";
import { engineNative } from "@stella/node-shared/shared/engine-native";

type Point = { x: number; y: number };

const win32PrimaryDisplay = (): EngineDisplay | null => {
  if (process.platform !== "win32") return null;
  const platform = engineNative()?.platform;
  if (platform) {
    try {
      const area = platform.workArea();
      if (area.width <= 0 || area.height <= 0) return null;
      const scaleFactor = area.dpi >= 96 ? area.dpi / 96 : 1;
      const workArea = { x: Math.round(area.x / scaleFactor), y: Math.round(area.y / scaleFactor), width: Math.round(area.width / scaleFactor), height: Math.round(area.height / scaleFactor) };
      const width = area.screenWidth > 0 ? Math.round(area.screenWidth / scaleFactor) : workArea.x + workArea.width;
      const height = area.screenHeight > 0 ? Math.round(area.screenHeight / scaleFactor) : workArea.y + workArea.height;
      return { id: 1, label: "Display", primary: true, bounds: { x: 0, y: 0, width, height }, workArea, scaleFactor };
    } catch {
      return null;
    }
  }
  if (typeof (globalThis as Record<string, unknown>).Bun === "undefined") return null;
  try {
    const ffi = require("bun:ffi") as {
      dlopen: (p: string, s: Record<string, { args: string[]; returns: string }>) => { symbols: Record<string, (...a: unknown[]) => number> };
      ptr: (b: ArrayBufferView) => number;
    };
    const user32 = ffi.dlopen("user32.dll", {
      GetSystemMetrics: { args: ["i32"], returns: "i32" },
      SystemParametersInfoW: { args: ["u32", "u32", "ptr", "u32"], returns: "i32" },
      GetDpiForSystem: { args: [], returns: "u32" },
      SetThreadDpiAwarenessContext: { args: ["i64"], returns: "i64" },
    });
    // Temporarily switch this thread to PER_MONITOR_AWARE_V2 (-4) so physical pixels and DPI
    // match engine/src/windows.rs even when the Bun host process is DPI-unaware.
    const prevCtx = user32.symbols.SetThreadDpiAwarenessContext!(-4n);
    let physW = 0, physH = 0, dpi = 96, ok = 0;
    const rectBuf = new Int32Array(4);
    try {
      physW = user32.symbols.GetSystemMetrics!(0); // SM_CXSCREEN
      physH = user32.symbols.GetSystemMetrics!(1); // SM_CYSCREEN
      dpi = user32.symbols.GetDpiForSystem!();
      ok = user32.symbols.SystemParametersInfoW!(0x0030 /* SPI_GETWORKAREA */, 0, ffi.ptr(rectBuf), 0);
    } finally {
      if (prevCtx) user32.symbols.SetThreadDpiAwarenessContext!(prevCtx);
    }
    if (physW <= 0 || physH <= 0) return null;
    const scaleFactor = dpi >= 96 ? dpi / 96 : 1;
    const width = Math.round(physW / scaleFactor);
    const height = Math.round(physH / scaleFactor);
    const workArea = ok
      ? {
          x: Math.round(rectBuf[0]! / scaleFactor),
          y: Math.round(rectBuf[1]! / scaleFactor),
          width: Math.round((rectBuf[2]! - rectBuf[0]!) / scaleFactor),
          height: Math.round((rectBuf[3]! - rectBuf[1]!) / scaleFactor),
        }
      : { x: 0, y: 0, width, height };
    return { id: 1, label: "Display", primary: true, bounds: { x: 0, y: 0, width, height }, workArea, scaleFactor };
  } catch {
    return null;
  }
};

const fallbackDisplay = (): EngineDisplay => {
  if (!process.env.STELLA_RUNE_SCREEN_W && !process.env.STELLA_RUNE_SCREEN_H) {
    const native = win32PrimaryDisplay();
    if (native) return native;
  }
  const width = Number(process.env.STELLA_RUNE_SCREEN_W ?? 1920);
  const height = Number(process.env.STELLA_RUNE_SCREEN_H ?? 1080);
  return { id: 1, label: "Display", primary: true, bounds: { x: 0, y: 0, width, height }, workArea: { x: 0, y: 0, width, height }, scaleFactor: 1 };
};

const complete = (d: EngineDisplay) => ({
  rotation: 0,
  internal: false,
  colorDepth: 24,
  detected: true,
  label: "",
  ...d,
  size: { width: d.bounds.width, height: d.bounds.height },
});

export type Display = ReturnType<typeof complete>;

const displaysFile = () => join(resolveRuntimeStatePath(), "displays.json");

/** The displays the engine reported last run: the boot then needs no answer from the engine, which comes once its window is up. */
const lastRunDisplays = (): EngineDisplay[] | null => {
  if (process.platform === "win32") return null;
  try {
    const list = JSON.parse(readFileSync(displaysFile(), "utf8")) as EngineDisplay[];
    const valid = Array.isArray(list) && list.length > 0 && list.every((d) => d?.bounds && d.workArea && typeof d.scaleFactor === "number");
    return valid ? list : null;
  } catch {
    return null;
  }
};

const seeded = lastRunDisplays();
let persisted = seeded ? JSON.stringify(seeded) : "";
let displays: Display[] = seeded ? seeded.map(complete) : [complete(fallbackDisplay())];

/** Whether the displays are known before the engine answers (last run's list). */
export const displaysSeeded = () => seeded !== null;

const persistDisplays = (list: EngineDisplay[]) => {
  const text = JSON.stringify(list);
  if (text === persisted) return;
  persisted = text;
  const file = displaysFile();
  const tmp = `${file}.${process.pid}.tmp`;
  void writeFile(tmp, text).then(() => rename(tmp, file)).catch(() => {});
};
let displaysFetchedAt = 0;
let cursor: Point = { x: 0, y: 0 };
let refreshing: Promise<void> | null = null;
const DISPLAY_REFRESH_TTL_MS = 5_000;

const sameRect = (
  a: { x: number; y: number; width: number; height: number } | undefined,
  b: { x: number; y: number; width: number; height: number } | undefined,
) => {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
};

const sameDisplay = (a: Display, b: Display) =>
  a === b ||
  (a.id === b.id &&
    a.label === b.label &&
    a.primary === b.primary &&
    a.scaleFactor === b.scaleFactor &&
    a.rotation === b.rotation &&
    a.internal === b.internal &&
    a.colorDepth === b.colorDepth &&
    a.detected === b.detected &&
    sameRect(a.bounds, b.bounds) &&
    sameRect(a.workArea, b.workArea) &&
    sameRect(a.physical, b.physical));

const sameDisplays = (a: Display[], b: Display[]) =>
  a.length === b.length && a.every((d, i) => sameDisplay(d, b[i]!));

const maybeRefreshDisplays = () => {
  if (displaysFetchedAt === 0 || Date.now() - displaysFetchedAt >= DISPLAY_REFRESH_TTL_MS) {
    void refreshDisplays();
  }
};

const primary = (): Display => displays.find((d) => d.primary) ?? displays[0]!;

const physicalOf = (d: Display) => {
  if (d.physical) return d.physical;
  const k = d.scaleFactor || 1;
  return { x: d.bounds.x * k, y: d.bounds.y * k, width: d.bounds.width * k, height: d.bounds.height * k };
};

const distanceSq = (r: { x: number; y: number; width: number; height: number }, p: Point) => {
  const dx = Math.max(r.x - p.x, 0, p.x - (r.x + r.width));
  const dy = Math.max(r.y - p.y, 0, p.y - (r.y + r.height));
  return dx * dx + dy * dy;
};

class Screen extends EventEmitter {
  constructor() { super(); this.setMaxListeners(0); attachHostScopeToEmitter(this); }
  getPrimaryDisplay(): Display { maybeRefreshDisplays(); return primary(); }
  getAllDisplays(): Display[] { maybeRefreshDisplays(); return [...displays]; }
  getCursorScreenPoint(): Point { void refreshCursor(); return { ...cursor }; }
  getDisplayNearestPoint(point: Point): Display {
    let best = primary();
    let bestDistance = Infinity;
    for (const d of displays) {
      const distance = distanceSq(d.bounds, point);
      if (distance < bestDistance) { best = d; bestDistance = distance; }
    }
    return best;
  }
  getDisplayMatching(rect: { x: number; y: number; width: number; height: number }): Display {
    let best = primary();
    let bestArea = -1;
    for (const d of displays) {
      const w = Math.min(rect.x + rect.width, d.bounds.x + d.bounds.width) - Math.max(rect.x, d.bounds.x);
      const h = Math.min(rect.y + rect.height, d.bounds.y + d.bounds.height) - Math.max(rect.y, d.bounds.y);
      const area = Math.max(0, w) * Math.max(0, h);
      if (area > bestArea) { best = d; bestArea = area; }
    }
    return bestArea > 0 ? best : this.getDisplayNearestPoint({ x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 });
  }
  /** Windows: a physical desktop-pixel point to DIP, as Electron does: find the display by its
   *  physical rect, then scale the offset from its physical origin onto its DIP origin. Monitors
   *  with different scales make the physical and DIP layouts differ, so neither the display nor
   *  the result can come from dividing the whole point by one scale. */
  screenToDipPoint(point: Point): Point {
    let best = primary();
    let bestDistance = Infinity;
    for (const d of displays) {
      const distance = distanceSq(physicalOf(d), point);
      if (distance < bestDistance) { best = d; bestDistance = distance; }
    }
    const scale = best.scaleFactor || 1;
    const phys = physicalOf(best);
    return { x: best.bounds.x + (point.x - phys.x) / scale, y: best.bounds.y + (point.y - phys.y) / scale };
  }
}

export const screen = new Screen();

export function primaryDisplaySync(): Display {
  return primary();
}

/** Takes the displays the engine reported; an empty report (no window yet) changes nothing. */
export function applyReportedDisplays(reported: EngineDisplay[]): void {
  if (reported.length === 0) return;
  if (process.platform !== "win32") persistDisplays(reported);
  const next = reported.map(complete);
  displaysFetchedAt = Date.now();
  if (sameDisplays(next, displays)) return;
  const before = new Map(displays.map((d) => [d.id, d]));
  const after = new Map(next.map((d) => [d.id, d]));
  displays = next;
  for (const d of next) {
    const old = before.get(d.id);
    if (!old) screen.emit("display-added", {}, d);
    else if (!sameDisplay(old, d)) screen.emit("display-metrics-changed", {}, d, ["bounds", "workArea", "scaleFactor"]);
  }
  for (const d of before.values()) if (!after.has(d.id)) screen.emit("display-removed", {}, d);
}

export async function refreshDisplays(): Promise<void> {
  const e = engine();
  if (!e || refreshing) return refreshing ?? undefined;
  refreshing = (async () => {
    try {
      applyReportedDisplays(await e.screen.displays());
    } catch {
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

let cursorPending = false;
async function refreshCursor() {
  const e = engine();
  if (!e || cursorPending) return;
  cursorPending = true;
  try { cursor = await e.screen.cursorPoint(); } catch {} finally { cursorPending = false; }
}

export async function cursorPoint(): Promise<Point> {
  await refreshCursor();
  return { ...cursor };
}

runAsKernel(() => {
  onEngine("display", () => { void refreshDisplays(); });
});
