import type { Effect, FxLayer } from "../../host/rune-jsx/props";
import { lookMaterial } from "../looks/seams";
import { derive, mix, type Shadow, type Tokens } from "../theme";

export type Material = { fx?: FxLayer; fill?: string; border?: string; shadows?: Shadow[] };

export function solidEdge(t: Tokens) {
  return t.material.contrast ? mix(t.c.foreground, 45, t.c.background) : t.c.borderStrong;
}


export function legibleGlass(t: Tokens, shadows: Material["shadows"], veil = t.dark ? 0.74 : 0.7): Material {
  return lookMaterial(t, "legible", standardLegibleGlass(t, shadows, veil));
}

function standardLegibleGlass(t: Tokens, shadows: Material["shadows"], veil: number): Material {
  const tint = t.c.background;
  if (t.material.solid) return { fill: tint, border: solidEdge(t), shadows };
  return {
    // Draws nothing; it makes the engine count the glass as painting, so over an App's page the whole panel is cut out
    // of the page (and shows the page's picture under the glass) rather than only its text and icons.
    fill: "transparent",
    shadows: t.dark ? undefined : [{ x: 0, y: 0, blur: 0, spread: 1, color: mix(t.c.foreground, 9, "transparent") }],
    fx: {
      glass: {
        bevel: 10,
        depth: 16,
        dispersion: 0.02,
        magnification: 1.02,
        frost: 0.15,
        frostSigma: 32,
        saturation: t.dark ? 1.7 : 1.55,
        perceptual: true,
        rim: t.dark ? 0.95 : 0.9,
        shadow: t.dark ? 0.34 : 0.085,
        veil,
        adapt: 0.2,
        tint,
        interactive: false,
      },
    },
  };
}

export const GLASS_ENTER = { scale: 0.96, dur: 0.18 } satisfies Effect;

export function dialogGlass(t: Tokens) {
  return derive(t, "dialog-glass", (t) => {
    const m = legibleGlass(t, t.shadow.xl, t.dark ? 0.86 : 0.88);
    return lookMaterial(t, "dialog", { ...m, enter: { scale: 0.96, dur: 0.24 } as Effect, exit: { scale: 0.97, dur: 0.12 } as Effect });
  });
}
