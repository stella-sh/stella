import { solidEdge, type Material } from "./legible-glass";
import { lookMaterial } from "../looks/seams";
import { alpha, derive, mix, type Gradient, type Tokens } from "../theme";

/**
 * Liquid Glass for the chrome that floats over the chat (the top bar's capsules, the scroll button,
 * the above-composer pills, and the composer), fitted to Apple's UIGlassEffect: a heavy veil of the
 * surface colour, a saturated hint of what is behind, a small blur, lensing within a few points of
 * the edge, a faint rim, and dark glass staying dark-tinted over bright content (never flipping to
 * light). Under Reduce Transparency or low-power solid fallback each is an opaque surface of the
 * glass's own tint with a stronger edge, as Apple's controls become.
 */
export function chromeGlass(t: Tokens) {
  return derive(t, "chrome-glass", (t) => lookMaterial(t, "chrome", standardChromeGlass(t)));
}

function standardChromeGlass(t: Tokens) {
  const base = { dispersion: 0.008, frost: 0.2, frostSigma: 17, perceptual: true, adapt: 0.22, bevel: 14 };
  const controlsTint = t.dark ? mix(t.c.overlaySurface, 54, t.c.background) : t.c.overlaySurface;
  const composerTint = t.dark ? mix(t.c.overlaySurface, 88, t.c.background) : t.c.overlaySurface;
  const hairline = t.dark ? t.c.border : alpha(t.c.border, 0.6);
  if (t.material.solid) {
    const edge = solidEdge(t);
    const controls: Material = { fill: composerTint, border: edge };
    return { controls, composer: { fill: composerTint, border: edge } as Material, composerInset: controls, clear: controls, hairline: edge, sheen: undefined };
  }
  const controls: Material = {
    fx: { glass: { ...base, depth: 60, magnification: 1.03, saturation: t.dark ? 2.8 : 1.9, rim: t.dark ? 0.95 : 0.9, shadow: 0, veil: t.dark ? 0.73 : 0.66, tint: controlsTint, interactive: true, plane: "chrome" } },
    shadows: t.dark
      ? [{ x: 0, y: 1, blur: 3, spread: 0, color: "rgba(0,0,0,0.22)" }, { x: 0, y: 2, blur: 7, spread: -2, color: "rgba(0,0,0,0.20)" }]
      : [{ x: 0, y: 1, blur: 2, spread: 0, color: "rgba(0,0,0,0.05)" }, { x: 0, y: 2, blur: 6, spread: -2, color: "rgba(0,0,0,0.06)" }],
  };
  const composer: Material = {
    fx: { glass: { ...base, depth: 50, magnification: 1.025, saturation: t.dark ? 2.2 : 1.9, rim: t.dark ? 0.92 : 0.85, shadow: t.dark ? 0.14 : 0.044, veil: 0.72, tint: composerTint, interactive: true, plane: "chrome" } },
  };
  // Raised clear-lens droplet for the concentric + button nested inside the frosted composer pill:
  // low veil avoids muddy double-veiling while a stronger optical lens + specular rim and delicate
  // contact shadow make it read as a raised glass bead on top of the composer pill.
  const composerInset: Material = {
    fx: {
      glass: {
        bevel: 11,
        depth: 38,
        dispersion: 0.006,
        magnification: 1.18,
        frost: 0.06,
        frostSigma: 10,
        saturation: 1.35,
        perceptual: true,
        rim: t.dark ? 1.05 : 1.0,
        shadow: 0,
        veil: t.dark ? 0.14 : 0.24,
        adapt: 0.28,
        tint: "#ffffff",
        interactive: true,
      },
    },
    shadows: t.dark
      ? [{ x: 0, y: 1, blur: 3, spread: 0, color: "rgba(0,0,0,0.34)" }, { x: 0, y: 2, blur: 6, spread: -2, color: "rgba(0,0,0,0.24)" }]
      : [{ x: 0, y: 1, blur: 3, spread: 0, color: "rgba(0,0,0,0.09)" }, { x: 0, y: 2, blur: 5, spread: -2, color: "rgba(0,0,0,0.07)" }],
  };
  // Apple "clear" glass for small controls over bright content (the jump button, photo controls).
  const clear: Material = {
    fx: {
      glass: {
        bevel: 14,
        depth: 52,
        dispersion: 0.01,
        magnification: 1.12,
        frost: 0.03,
        frostSigma: 14,
        saturation: 1.5,
        perceptual: true,
        rim: 1.0,
        shadow: t.dark ? 0.2 : 0.07,
        veil: t.dark ? 0.22 : 0.28,
        adapt: 0.25,
        tint: t.dark ? "#1c1c1e" : "#ffffff",
        interactive: true,
      },
    },
  };
  /** Subtle top-to-bottom internal sheen handled primarily by the shader's meniscus/rim. */
  const sheen: Gradient | undefined = t.dark ? { angle: 180, stops: [[0, "rgba(255,255,255,0)"], [1, "rgba(255,255,255,0.022)"]] } : undefined;
  return { controls, composer, composerInset, clear, hairline, sheen };
}
