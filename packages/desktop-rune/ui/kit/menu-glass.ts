import type { FxLayer, Glass } from "../../host/rune-jsx/props";
import { derive, mixOklch, type Tokens } from "../theme";
import { lookMaterial } from "../looks/seams";
import { GLASS_ENTER, legibleGlass, solidEdge } from "./legible-glass";

export const MENU_GLASS_RADIUS = 22;
export const POPOVER_GLASS_RADIUS = 18;

/**
 * `dense`: a large panel packed with colourful content (an emoji grid) is solid, like the glass's own solid
 * fallback: through glass, vivid bubbles and photos behind it read as smudges behind the grid.
 */
export function menuGlass(t: Tokens, dense = false) {
  return derive(t, dense ? "menu-glass-dense" : "menu-glass", (t) => {
    const shadows = t.dark ? [{ x: 0, y: 12, blur: 36, spread: -6, color: "rgba(0,0,0,0.5)" }] : [{ x: 0, y: 10, blur: 30, spread: -6, color: "rgba(0,0,0,0.14)" }];
    if (dense) return lookMaterial(t, "menu", { fill: t.c.background, border: solidEdge(t), shadows, fx: undefined, morph: undefined, morphReplace: undefined, enter: GLASS_ENTER, pill: mixOklch(t.c.foreground, t.dark ? 12 : 8, "transparent") });
    const m = legibleGlass(t, shadows);
    const glass = m.fx ? (m.fx as { glass: Glass }).glass : undefined;
    return lookMaterial(t, "menu", {
      ...m,
      morph: glass ? ({ glass: { ...glass, morphFrom: true, morphUnified: false } } as FxLayer) : undefined,
      morphReplace: glass ? ({ glass: { ...glass, morphFrom: true, morphUnified: true } } as FxLayer) : undefined,
      enter: GLASS_ENTER,
      pill: mixOklch(t.c.foreground, t.dark ? 12 : 8, "transparent"),
    });
  });
}
