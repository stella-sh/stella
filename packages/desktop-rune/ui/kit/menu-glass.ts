import type { FxLayer, Glass } from "../../host/rune-jsx/props";
import { derive, mixOklch, type Tokens } from "../theme";
import { lookMaterial } from "../looks/seams";
import { GLASS_ENTER, legibleGlass } from "./legible-glass";

/** Corner radius of a glass menu; its items are pills inset by the menu's padding. */
export const MENU_GLASS_RADIUS = 22;
/** Corner radius of a glass popover (free-form content rather than pill rows). */
export const POPOVER_GLASS_RADIUS = 18;

/**
 * Liquid Glass for menus and popovers (`legibleGlass`): one glass element per menu.
 * - `morph` (`morphUnified: false`): for triggers inside grouped multi-button capsules (top-bar groups,
 *   5-places capsule) where sibling buttons must stay visible and 1-tap switchable; panel grows out
 *   of the clicked button adjacent to the capsule and shrinks back into it.
 * - `morphReplace` (`morphUnified: true`): Apple's in-place bubble morph (WWDC25 219/284) for
 *   standalone single buttons (e.g. Stella `[✦ ⌃]` pill, composer `+` button); anchor on the trigger's
 *   own position (`gap = -triggerHeight`) so the button expands in place into the menu and reforms on close.
 */
export function menuGlass(t: Tokens) {
  return derive(t, "menu-glass", (t) => {
    const m = legibleGlass(t, t.dark ? [{ x: 0, y: 12, blur: 36, spread: -6, color: "rgba(0,0,0,0.5)" }] : [{ x: 0, y: 10, blur: 30, spread: -6, color: "rgba(0,0,0,0.14)" }]);
    const glass = m.fx ? (m.fx as { glass: Glass }).glass : undefined;
    return lookMaterial(t, "menu", {
      ...m,
      /** `fx` growing out of the element's anchor without hiding the trigger: for grouped multi-button capsules. */
      morph: glass ? ({ glass: { ...glass, morphFrom: true, morphUnified: false } } as FxLayer) : undefined,
      /** Apple in-place replace-morph (`morphUnified: true`): for standalone single buttons anchored on their own spot. */
      morphReplace: glass ? ({ glass: { ...glass, morphFrom: true, morphUnified: true } } as FxLayer) : undefined,
      // A phone pill occupies the menu's near edge. Absorb it instead of laying
      // another lens on top, and let the expansion read before the rows settle.
      pillMorph: glass ? ({ glass: { ...glass, morphFrom: true, morphUnified: true, morphMotion: { dur: 0.32, bounce: 0.12 } } } as FxLayer) : undefined,
      enter: GLASS_ENTER,
      /** The hover and selection pill, as the top bar's shown tab. */
      pill: mixOklch(t.c.foreground, t.dark ? 12 : 8, "transparent"),
    });
  });
}
