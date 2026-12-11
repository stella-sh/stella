import { solidEdge, type Material } from "./legible-glass";
import { lookMaterial } from "../looks/seams";
import { alpha, derive, mix, type Gradient, type Shadow, type Tokens } from "../theme";

export function chromeGlass(t: Tokens) {
  return derive(t, "chrome-glass", (t) => lookMaterial(t, "chrome", standardChromeGlass(t)));
}

// Light glass over a white page: white-on-white has no edge, so the slab gets a faint cool tint, a
// stronger specular rim, a cool hairline and a layered contact + ambient shadow. Dark mode keeps its own values.
const LIGHT_RIM = 1.35;
const LIGHT_HAIRLINE = "rgba(28,36,56,0.13)";
const LIGHT_SPECULAR = "rgba(255,255,255,0.95)";

function lightGlassTint(t: Tokens) {
  return mix("#3c4a66", 4.5, t.c.overlaySurface);
}

function lightLift(kind: "controls" | "composer" | "inset"): Shadow[] {
  const hairline: Shadow = { x: 0, y: 0, blur: 0, spread: 0.5, color: LIGHT_HAIRLINE };
  const specular: Shadow = { x: 0, y: 1, blur: 0, spread: 0, color: LIGHT_SPECULAR, inset: true };
  if (kind === "inset") return [hairline, specular, { x: 0, y: 1, blur: 1.5, spread: 0, color: "rgba(20,28,48,0.06)" }, { x: 0, y: 2, blur: 5, spread: -1, color: "rgba(20,28,48,0.045)" }];
  if (kind === "composer") return [hairline, specular, { x: 0, y: 1, blur: 1.5, spread: 0, color: "rgba(20,28,48,0.04)" }, { x: 0, y: 6, blur: 22, spread: -8, color: "rgba(20,28,48,0.085)" }];
  return [hairline, specular, { x: 0, y: 1, blur: 1.5, spread: 0, color: "rgba(20,28,48,0.05)" }, { x: 0, y: 4, blur: 12, spread: -4, color: "rgba(20,28,48,0.075)" }];
}

function standardChromeGlass(t: Tokens) {
  const base = { dispersion: 0.008, frost: 0.2, frostSigma: 17, perceptual: true, adapt: 0.22, bevel: 14 };
  const controlsTint = t.dark ? mix(t.c.overlaySurface, 54, t.c.background) : lightGlassTint(t);
  const composerTint = t.dark ? mix(t.c.overlaySurface, 88, t.c.background) : lightGlassTint(t);
  const hairline = t.dark ? t.c.border : alpha(t.c.border, 0.6);
  if (t.material.solid) {
    const edge = solidEdge(t);
    const controls: Material = { fill: composerTint, border: edge };
    return { controls, composer: { fill: composerTint, border: edge } as Material, composerInset: controls, clear: controls, hairline: edge, sheen: undefined };
  }
  const controls: Material = {
    fx: { glass: { ...base, depth: 60, magnification: 1.03, saturation: t.dark ? 2.8 : 1.9, rim: t.dark ? 0.95 : LIGHT_RIM, shadow: 0, veil: t.dark ? 0.73 : 0.78, tint: controlsTint, interactive: true, plane: "chrome" } },
    shadows: t.dark
      ? [{ x: 0, y: 1, blur: 3, spread: 0, color: "rgba(0,0,0,0.22)" }, { x: 0, y: 2, blur: 7, spread: -2, color: "rgba(0,0,0,0.20)" }]
      : lightLift("controls"),
  };
  const composer: Material = {
    fx: { glass: { ...base, depth: 50, magnification: 1.025, saturation: t.dark ? 2.2 : 1.9, rim: t.dark ? 0.92 : LIGHT_RIM, shadow: t.dark ? 0.14 : 0.045, veil: t.dark ? 0.72 : 0.8, tint: composerTint, interactive: true, plane: "chrome" } },
    shadows: t.dark ? undefined : lightLift("composer"),
  };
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
      : lightLift("inset"),
  };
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
  const sheen: Gradient | undefined = t.dark ? { angle: 180, stops: [[0, "rgba(255,255,255,0)"], [1, "rgba(255,255,255,0.022)"]] } : undefined;
  return { controls, composer, composerInset, clear, hairline, sheen };
}
