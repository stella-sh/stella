import type { FxLayer, Glass } from "../../host/rune-jsx/props";
import { derive, mixOklch, type Tokens } from "../theme";
import { lookMaterial } from "../looks/seams";
import { GLASS_ENTER, legibleGlass } from "./legible-glass";

export const MENU_GLASS_RADIUS = 22;
export const POPOVER_GLASS_RADIUS = 18;

export function menuGlass(t: Tokens) {
  return derive(t, "menu-glass", (t) => {
    const m = legibleGlass(t, t.dark ? [{ x: 0, y: 12, blur: 36, spread: -6, color: "rgba(0,0,0,0.5)" }] : [{ x: 0, y: 10, blur: 30, spread: -6, color: "rgba(0,0,0,0.14)" }]);
    const glass = m.fx ? (m.fx as { glass: Glass }).glass : undefined;
    return lookMaterial(t, "menu", {
      ...m,
      morph: glass ? ({ glass: { ...glass, morphFrom: true, morphUnified: false } } as FxLayer) : undefined,
      morphReplace: glass ? ({ glass: { ...glass, morphFrom: true, morphUnified: true } } as FxLayer) : undefined,
      // A phone pill occupies the menu's near edge. Absorb it instead of laying
      // another lens on top, and let the expansion read before the rows settle.
      pillMorph: glass ? ({ glass: { ...glass, morphFrom: true, morphUnified: true, morphMotion: { dur: 0.32, bounce: 0.12 } } } as FxLayer) : undefined,
      enter: GLASS_ENTER,
      pill: mixOklch(t.c.foreground, t.dark ? 12 : 8, "transparent"),
    });
  });
}
