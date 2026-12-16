import { chromeGlass } from "./glass";
import type { Material } from "../kit/legible-glass";
import { alpha, derive, fixed, type Tokens } from "../theme";

/**
 * The viewer row and the composer travel together over a live, full-screen page. Reading
 * the backdrop for both stacks splits each scroll and keyboard frame into full-screen
 * render passes. Keep the tint, edge and elevation, but draw them in the page's pass.
 * Solid materials (including Reduce Transparency) keep their own fill and edge.
 */
export function phoneViewerMaterial(t: Tokens, part: "controls" | "composer"): Material {
  return derive(t, `phone-viewer-${part}`, (k) => {
    const material = chromeGlass(k)[part];
    const glass = material.fx && "glass" in material.fx ? material.fx.glass : undefined;
    if (!glass) return material;
    const { tint } = glass as { tint?: unknown };
    return {
      fill: alpha(typeof tint === "string" ? tint : k.c.overlaySurface, k.dark ? 0.96 : 0.95),
      shadows: [
        { x: 0, y: 0, spread: 0.5, blur: 0, color: alpha(k.c.foreground, 0.14) },
        { x: 0, y: 2, blur: 9, spread: -2, color: alpha(fixed.black, k.dark ? 0.24 : 0.14) },
      ],
    };
  });
}