import { useSyncExternalStore } from "react";
import type { Appearance } from "../../host/bridge";
import { GLASS_MATERIAL, type MaterialPrefs } from "./tokens";

/**
 * Liquid Glass stays enabled on all desktop hardware (including 8 GB Windows laptops),
 * respecting OS Reduce Transparency / Transparency Effects / Increase Contrast / Forced Colors.
 * Explicit `STELLA_LOW_MEMORY_WINDOWS=1` still forces solid material for benchmarking/diagnostics.
 */
const FORCE_SOLID = (() => {
  try {
    return typeof process !== "undefined" && process.env?.STELLA_LOW_MEMORY_WINDOWS === "1";
  } catch {
    return false;
  }
})();
const BASE: MaterialPrefs = FORCE_SOLID ? { solid: true, contrast: false } : GLASS_MATERIAL;

/** Apple turns Reduce Transparency on with Increase Contrast; a contrast theme flattens materials too. */
const fromAppearance = (a: Appearance): MaterialPrefs => {
  const contrast = Boolean(a.increaseContrast || a.forcedColors);
  return { solid: FORCE_SOLID || contrast || Boolean(a.reduceTransparency), contrast };
};

// On Windows when the splash screen is skipped, render frame 1 with solid matching glass
// surfaces so the real chat + composer paints immediately AND triggers engine/src/fx.rs's
// off-thread `gpu_ahead` shader prewarm instead of stalling the draw thread for ~4.6 s.
let deferGlassOnFirstFrame =
  !FORCE_SOLID &&
  typeof process !== "undefined" &&
  process.platform === "win32" &&
  process.env?.STELLA_RUNE_LAUNCH_FRAME !== "1";

let prefs: MaterialPrefs = BASE;
let effective: MaterialPrefs = deferGlassOnFirstFrame ? { solid: true, contrast: prefs.contrast } : prefs;
let started = false;
const listeners = new Set<() => void>();

const syncEffective = () => {
  const next = deferGlassOnFirstFrame
    ? { solid: true, contrast: prefs.contrast }
    : prefs;
  if (next.solid === effective.solid && next.contrast === effective.contrast) return;
  effective = next.solid || next.contrast ? next : GLASS_MATERIAL;
  for (const listener of listeners) listener();
};

const set = (next: MaterialPrefs) => {
  if (next.solid === prefs.solid && next.contrast === prefs.contrast) return;
  prefs = next.solid || next.contrast ? next : GLASS_MATERIAL;
  syncEffective();
};

const start = () => {
  if (started) return;
  if (typeof stella === "undefined") return;
  started = true;
  if (deferGlassOnFirstFrame) {
    // Release glass right after frame 1 paints and kicks off fx-ahead on a background thread.
    const t = setTimeout(() => {
      deferGlassOnFirstFrame = false;
      syncEffective();
    }, 100);
    t.unref?.();
  }
  stella.on("appearance", (e) => set(fromAppearance(e)));
  void stella.engine.appearance.get().then((a) => set(fromAppearance(a))).catch(() => {});
};

const subscribe = (listener: () => void) => {
  start();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

const read = () => effective;

/** The system's Reduce Transparency and contrast settings, as the engine's `appearance` event reports them, and low-power hardware. */
export const useMaterialPrefs = (): MaterialPrefs => useSyncExternalStore(subscribe, read, read);
