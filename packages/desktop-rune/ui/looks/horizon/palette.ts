import type { ThemeColors } from "@stella/theme";
import type { Glass } from "../../../host/rune-jsx/props";
import type { Material } from "../../kit/legible-glass";
import type { Tokens } from "../../theme/tokens";
import { tintSky } from "./clock";
import { clamp, hex, lab, lerp, mix, smooth, type Lab } from "./colour";
import type { Sky } from "./sky";

/**
 * The interface's colours for a sky: surfaces take the air's own hue, the accent is the light of
 * the hour (the sun's warmth near the horizon, the sky's blue otherwise), and text keeps its
 * contrast whatever the hour.
 */

/** `c` at lightness `l`, with no more colour than `most`. */
function ink(c: Lab, l: number, most: number): Lab {
  const chroma = Math.hypot(c[1], c[2]);
  const k = chroma > most ? most / chroma : 1;
  return [l, c[1] * k, c[2] * k];
}

/** From `a` to `b` without greying on the way: the blend keeps as much colour as its ends have. */
function through(a: Lab, b: Lab, t: number): Lab {
  const c = mix(a, b, t);
  const chroma = Math.hypot(c[1], c[2]) || 1;
  const k = lerp(Math.hypot(a[1], a[2]), Math.hypot(b[1], b[2]), t) / chroma;
  return [c[0], c[1] * k, c[2] * k];
}

/** The accent a sky lends: its own blue, turning through rose to the low sun's colour in the golden hours. */
export function accentOf(sky: Sky): Lab {
  const warmth = clamp(sky.tone.warmth) ** 1.3 * 0.92;
  if (sky.dark) return through(mix(lab("#a3b8ff"), lab("#7cc0ff"), sky.day), lab(sky.dawn ? "#ffb4a2" : "#ffb57c"), warmth);
  return through(lab("#0b62c6"), lab(sky.dawn ? "#b2446c" : "#b25318"), warmth);
}

export function paletteOf(sky: Sky): ThemeColors {
  const { zenith, mid, horizon, warm, warmth } = sky.tone;
  const accent = accentOf(sky);
  if (sky.dark) {
    const base = mix(mix(zenith, mid, 0.45), warm, warmth * 0.12);
    const text = mix(horizon, warm, warmth * 0.3);
    return {
      background: hex(ink(base, 0.205, 0.05)),
      backgroundWeak: hex(ink(base, 0.24, 0.05)),
      backgroundStrong: hex(ink(base, 0.175, 0.045)),
      foreground: hex(ink(text, 0.96, 0.016)),
      foregroundWeak: hex(ink(text, 0.84, 0.028)),
      foregroundStrong: "#ffffff",
      primary: hex(accent),
      primaryForeground: hex(ink(base, 0.17, 0.04)),
      success: "#74dcae",
      warning: "#f3c574",
      error: "#ff9086",
      info: hex(mix(accent, lab("#74cdf0"), 0.5)),
      interactive: hex(accent),
      border: hex(ink(base, 0.35, 0.05)),
      borderWeak: hex(ink(base, 0.285, 0.05)),
      borderStrong: hex(ink(base, 0.46, 0.05)),
      card: hex(ink(base, 0.245, 0.05), 0.9),
      cardForeground: hex(ink(text, 0.96, 0.016)),
      muted: hex(ink(base, 0.265, 0.05)),
      mutedForeground: hex(ink(text, 0.82, 0.03)),
      accent: hex(mix(accent, lab("#ffd08a"), 0.5)),
      accentForeground: hex(ink(base, 0.17, 0.04)),
    };
  }
  const base = mix(mix(horizon, mid, 0.3), warm, warmth * 0.25);
  return {
    background: hex(ink(base, 0.972, 0.012)),
    backgroundWeak: hex(ink(base, 0.945, 0.018)),
    backgroundStrong: hex(ink(base, 0.99, 0.006)),
    foreground: hex(ink(zenith, 0.25, 0.06)),
    foregroundWeak: hex(ink(zenith, 0.34, 0.055)),
    foregroundStrong: hex(ink(zenith, 0.17, 0.05)),
    primary: hex(accent),
    primaryForeground: "#ffffff",
    success: "#1c9a70",
    warning: "#b27410",
    error: "#cc4740",
    info: hex(mix(accent, lab("#1c86b8"), 0.5)),
    interactive: hex(accent),
    border: hex(ink(base, 0.85, 0.03)),
    borderWeak: hex(ink(base, 0.905, 0.024)),
    borderStrong: hex(ink(base, 0.72, 0.035)),
    card: "#ffffffe0",
    cardForeground: hex(ink(zenith, 0.25, 0.06)),
    muted: hex(ink(base, 0.93, 0.022)),
    mutedForeground: hex(ink(zenith, 0.36, 0.055)),
    accent: hex(mix(accent, lab("#c47a1c"), 0.5)),
    accentForeground: hex(ink(zenith, 0.25, 0.06)),
  };
}

/** The last word over the derived tokens: weak text stays strong enough to read on open sky (stronger still while the horizon is bright), and the bubbles are panes of the hour's air. */
export function tokensOf(t: Tokens): Tokens {
  const sky = tintSky();
  const fg = lab(t.c.foreground.slice(0, 7));
  const bg = lab(t.c.background.slice(0, 7));
  const accent = accentOf(sky);
  const bright = smooth(-9, 1, sky.alt);
  const low = clamp(sky.tone.warmth);
  const weak = hex(t.dark ? [0.86 + 0.08 * bright, fg[1], fg[2]] : [0.33 - 0.07 * low, fg[1], fg[2]]);
  const weaker = hex(t.dark ? [0.78 + 0.12 * bright, fg[1], fg[2]] : [0.4 - 0.1 * low, fg[1], fg[2]]);
  const pane = t.material.solid ? 1 : t.dark ? 0.74 : 0.8;
  const user = t.dark ? ink(accent, 0.37, 0.085) : accent;
  return {
    ...t,
    c: {
      ...t.c,
      textWeak: weak,
      textWeaker: weaker,
      textMuted: weaker,
      chatAssistantBubbleFillTop: hex(t.dark ? bg : lab("#ffffff"), pane - 0.06),
      chatAssistantBubbleFillBottom: hex(t.dark ? bg : lab("#ffffff"), pane),
      chatUserBubbleFill: hex(user, t.material.solid ? 1 : t.dark ? 0.86 : 0.94),
      chatUserBubbleText: t.dark ? t.c.foreground : "#ffffff",
    },
    gradient: {
      ...t.gradient,
      assistantBubble: { angle: 180, stops: [[0, hex(t.dark ? bg : lab("#ffffff"), pane - 0.06)], [1, hex(t.dark ? bg : lab("#ffffff"), pane)]] },
    },
  };
}

/** Where the hour's light comes from across the window, for the glass's rim: the sun, the moon once it is night, the usual top-left otherwise. */
export function lightAngle(sky: Sky): number {
  const body = sky.alt > -6 ? sky.sun : sky.moon.show > 0.3 ? sky.moon : null;
  return body ? Math.atan2(-(Math.max(0, body.y) * 710 + 70), body.x * 640) : -2.09;
}

type Chrome = { controls: Material; composer: Material; composerInset: Material; clear: Material; hairline: string; sheen: unknown };
const glassOf = (m: Material, over: Partial<Glass>): Material => {
  const fx = m.fx as { glass?: Glass } | undefined;
  return fx?.glass ? { ...m, fx: { glass: { ...fx.glass, ...over } } } : m;
};

/** The floating chrome as thinner glass than Stella's own, so the sky shows through it, lit from where the sun or moon stands. The composer stands on the ground, where only the conversation passes under it, so its pane is dense. */
export function chromeOf<M>(t: Tokens, base: M): M {
  if (t.material.solid) return base;
  const m = base as unknown as Chrome;
  const light = lightAngle(tintSky());
  const lift = t.dark ? [{ x: 0, y: 10, blur: 28, spread: -10, color: "rgba(0,4,18,0.42)" }] : [{ x: 0, y: 8, blur: 24, spread: -10, color: "rgba(20,50,100,0.2)" }];
  return {
    ...m,
    controls: { ...glassOf(m.controls, { veil: t.dark ? 0.5 : 0.58, adapt: 0.5, lightAngle: light, rim: 1.3, saturation: t.dark ? 1.7 : 1.12, frost: 0.14, frostSigma: 14 }), shadows: lift },
    composer: glassOf(m.composer, { veil: t.dark ? 0.86 : 0.92, adapt: 0.45, lightAngle: light, rim: 1.25, saturation: t.dark ? 1.4 : 1.1, frost: 0.34, frostSigma: 22 }),
    composerInset: glassOf(m.composerInset, { lightAngle: light }),
    clear: glassOf(m.clear, { lightAngle: light }),
  } as unknown as M;
}

/** Menus, popovers, dialogs and toasts: legible glass, lit from the same side. */
export function legibleOf<M>(t: Tokens, base: M): M {
  if (t.material.solid) return base;
  return glassOf(base as unknown as Material, { lightAngle: lightAngle(tintSky()), rim: 1.2, ...(t.dark ? null : { saturation: 1.02, veil: 0.8 }) }) as unknown as M;
}
