import { moonAt, sunAt, type Place } from "./astro";
import { bound, clamp, hex, keyed, lab, lerp, mix, smooth, type Lab } from "./colour";

/**
 * The sky for one instant: every colour and position the scene and the interface need, worked out
 * from where the sun and moon are. The colours are painted by eye as a table over the sun's
 * altitude (clear air scatters blue overhead and pales toward the horizon; a low sun reddens the
 * haze round it and leaves a rose band over the Earth's blue shadow opposite; ozone keeps the
 * zenith blue through twilight), and everything between two rows is mixed in OKLab.
 */
const DEG = 180 / Math.PI;
const L = (...list: string[]) => list.map(lab);

/** Where each of a sky ramp's six colours sits between the top of the window and the horizon. */
const AT = [0, 0.26, 0.5, 0.71, 0.88, 1] as const;

type Row6 = readonly [number, Lab, Lab, Lab, Lab, Lab, Lab];
const ramp = (alt: number, ...c: string[]) => [alt, ...L(...c)] as unknown as Row6;

/** Zenith to horizon, by the sun's altitude in degrees. */
const AIR: readonly Row6[] = [
  ramp(-18, "#03050d", "#060a18", "#0a1024", "#0e1730", "#131e3b", "#182544"),
  ramp(-12, "#050916", "#0a1126", "#101b3a", "#18284e", "#22365f", "#2e466f"),
  ramp(-8, "#0a1330", "#111e48", "#1a2d62", "#29427c", "#3e5a90", "#5a6f9a"),
  ramp(-5, "#13224c", "#1d3468", "#2d4b88", "#4a69a2", "#7584ae", "#9a8fa8"),
  ramp(-2, "#1d3565", "#2c4c84", "#4669a2", "#7189b6", "#a89fb6", "#c9a5a2"),
  ramp(0, "#274579", "#3a6098", "#5a80b2", "#8e9fc0", "#c9b0ae", "#e2b698"),
  ramp(3, "#2c5898", "#4275b4", "#6795c8", "#9db5d2", "#d6c6b6", "#eecda0"),
  ramp(8, "#2866b4", "#4284c8", "#6aa3d8", "#a0c2e2", "#d0d8da", "#ecdfc0"),
  ramp(18, "#1f63bc", "#3a82d0", "#62a2e0", "#94c0ea", "#c4daee", "#e0e8e8"),
  ramp(40, "#195cba", "#2f7bd2", "#5399e2", "#86bbee", "#b6d6f4", "#d6e8f6"),
  ramp(70, "#1456b6", "#2974d0", "#4a93e2", "#7cb5ee", "#aed2f5", "#d2e6f8"),
];

/** Under a bright moon the night is blue, not black. */
const MOONLIT = L("#0a1230", "#101c44", "#182a5a", "#22396e", "#2d497f", "#3a5a8e");

type Glow = readonly [number, number, Lab, Lab, Lab, number, number];
const glow = (alt: number, strength: number, core: string, body: string, edge: string, rx: number, ry: number) => [alt, strength, lab(core), lab(body), lab(edge), rx, ry] as unknown as Glow;

/** The haze round a low sun: strength, three colours from the sun outward, and its reach across and up the window. */
const DUSK: readonly Glow[] = [
  glow(-16, 0, "#6a3038", "#3a2444", "#1c1c3c", 0.5, 0.1),
  glow(-12, 0.3, "#b04a38", "#6a3050", "#2a2450", 0.55, 0.13),
  glow(-8, 0.66, "#f0703a", "#b04a5c", "#4a3a78", 0.62, 0.19),
  glow(-5, 0.9, "#ff8f3e", "#e8605e", "#7a5a96", 0.72, 0.27),
  glow(-2, 1, "#ffb650", "#ff8458", "#c06a8c", 0.82, 0.36),
  glow(0, 1, "#ffd684", "#ffa25a", "#e0808a", 0.86, 0.42),
  glow(4, 0.74, "#ffe6aa", "#ffc680", "#f0a890", 0.82, 0.44),
  glow(10, 0.36, "#fff2d0", "#ffe2b0", "#f6d0b0", 0.72, 0.4),
  glow(20, 0, "#fff8e8", "#fff0d0", "#f8e8d8", 0.6, 0.36),
];
/** Dawn is cleaner and rosier than dusk: the night has let the dust settle. */
const DAWN: readonly Glow[] = [
  glow(-16, 0, "#5a3048", "#34244a", "#1c1c3c", 0.5, 0.1),
  glow(-12, 0.28, "#a04a5a", "#5a3460", "#28264f", 0.55, 0.13),
  glow(-8, 0.62, "#f07a62", "#b05278", "#463c7c", 0.62, 0.19),
  glow(-5, 0.88, "#ff9a6a", "#ea6e86", "#7a62a2", 0.72, 0.27),
  glow(-2, 1, "#ffc078", "#ff9288", "#c478a4", 0.82, 0.36),
  glow(0, 1, "#ffdc9a", "#ffb08a", "#e690a6", 0.86, 0.42),
  glow(4, 0.7, "#ffeabc", "#ffd0a4", "#f2b4b0", 0.82, 0.44),
  glow(10, 0.32, "#fff4da", "#ffe8c4", "#f8d8c8", 0.72, 0.4),
  glow(20, 0, "#fff8e8", "#fff0d0", "#f8e8d8", 0.6, 0.36),
];

type Row2 = readonly [number, Lab, Lab];
type Row1 = readonly [number, Lab];
const two = (alt: number, a: string, b: string) => [alt, lab(a), lab(b)] as unknown as Row2;
const one = (alt: number, a: string) => [alt, lab(a)] as unknown as Row1;

/** A cloud's sunlit and shaded sides. */
const CLOUD: readonly Row2[] = [two(-18, "#222b46", "#0d1222"), two(-9, "#4d5484", "#1f2646"), two(-5, "#b06e88", "#40426c"), two(-1.5, "#ff9a6c", "#6a587e"), two(2, "#ffc48c", "#8c7c98"), two(8, "#fff0d8", "#a9b2ca"), two(22, "#ffffff", "#b4c6de")];
/** The sun's disc and the light immediately round it. */
const SUN: readonly Row2[] = [two(-2, "#ff6a34", "#ff5a30"), two(0, "#ff8438", "#ff7a3a"), two(3, "#ffb04e", "#ffa050"), two(8, "#ffdc8c", "#ffd088"), two(16, "#fff3cc", "#fff0c8"), two(30, "#fffcf0", "#ffffff")];
/** The nearest ground, before the air between tints it toward the horizon. */
const GROUND: readonly Row1[] = [one(-18, "#03050c"), one(-8, "#0c1024"), one(-3, "#1c1830"), one(0, "#2a1f36"), one(4, "#30304e"), one(12, "#27436e"), one(40, "#1f4478")];

/** How far the eye sees into the dark, as the faintest magnitude showing, by the sun's altitude. */
const DEPTH: readonly (readonly [number, number])[] = [[-18, 6.5], [-15, 5.8], [-12, 4.8], [-9, 3.3], [-6.5, 1.6], [-4.5, 0.2], [-3, -1.2], [-1, -3], [0, -6]];

export type Sky = {
  ms: number;
  dark: boolean;
  /** The sun's altitude in degrees. */
  alt: number;
  /** Morning: the sun is still climbing toward the meridian. */
  dawn: boolean;
  /** 0 at night to 1 in full daylight. */
  day: number;
  /** On a dome seen from the side: `x` -1..1 across the window (east and west at its edges), `y` 0 at the horizon to 1 overhead. */
  sun: { x: number; y: number; hour: number; dec: number; disc: string; halo: string; show: number };
  moon: { x: number; y: number; hour: number; dec: number; alt: number; lit: number; age: number; show: number; glow: number };
  /** Top of the window to the horizon. */
  air: [number, string][];
  /** The low sun's haze: stops from the sun outward, and its reach as fractions of the window's width and height. */
  glow: { stops: [number, string][]; rx: number; ry: number } | null;
  /** The rose band over the Earth's shadow, opposite a sun on the horizon. */
  belt: [number, string][] | null;
  /** The glare round a sun that is up. */
  glare: [number, string][] | null;
  /** The faintest star magnitude showing. */
  depth: number;
  cloud: { lit: string; shade: string; alpha: number };
  /** Ridges from the farthest to the nearest, and the mist lying between them. */
  land: string[];
  mist: string;
  /** The near rise the strip stands on: deep at every hour, so light ink reads on it. */
  ground: string;
  /** What the interface is tinted from. */
  tone: { zenith: Lab; mid: Lab; horizon: Lab; warm: Lab; warmth: number };
};

const stops = (list: readonly (readonly [number, Lab, number])[]) => list.map(([at, c, a]) => [at, hex(c, a)] as [number, string]);

export function skyAt(ms: number, place: Place, wantsDark: boolean): Sky {
  const s = sunAt(ms, place);
  const m = moonAt(ms, place);
  const alt = s.alt * DEG;
  const side = place.lat >= 0 ? 1 : -1;
  const dawn = s.hour < 0;
  const dark = wantsDark || alt < DARK_BELOW;
  const day = smooth(-6, 8, alt);

  const moonUp = smooth(-2, 6, m.alt * DEG);
  const moonlight = moonUp * m.lit * (1 - smooth(-14, -6, alt));

  let air = keyed(AIR, alt) as unknown as Lab[];
  if (moonlight > 0) air = air.map((c, i) => mix(c, MOONLIT[i]!, moonlight * 0.6));
  // Text over the sky has to read, so the sky stays on its mode's side of the light: deep by
  // dark, luminous by light. Night is already deep; this only reaches a dark-mode day.
  air = air.map((c, i) => (dark ? bound(c, DEEP[i]!, "under") : bound(c, AIRY[i]!, "over")));

  const [strength, core, body, edge, rx, ry] = keyed(dawn ? DAWN : DUSK, alt) as unknown as [number, Lab, Lab, Lab, number, number];
  const cap = (c: Lab, limit: number) => (dark ? bound(c, limit, "under") : c);
  const glow =
    strength > 0.01
      ? {
          stops: stops([[0, cap(core, 0.36), strength], [0.16, cap(mix(core, body, 0.5), 0.3), strength * 0.86], [0.4, cap(body, 0.2), strength * 0.6], [0.72, cap(edge, 0.14), strength * 0.26], [1, cap(edge, 0.14), 0]]),
          rx,
          ry,
        }
      : null;

  const rose = smooth(-9, -3.5, alt) * (1 - smooth(-1.5, 3.5, alt));
  const belt =
    rose > 0.01
      ? stops([[0, cap(lab("#51618c"), 0.12), rose * 0.6], [0.3, cap(lab("#8a78a6"), 0.16), rose * 0.5], [0.52, cap(lab(dawn ? "#e39ab0" : "#dc92a0"), 0.2), rose * 0.46], [0.78, cap(lab("#b890b4"), 0.16), rose * 0.2], [1, lab("#8a80b0"), 0]])
      : null;

  const [whiteDisc, whiteHalo] = keyed(SUN, alt) as unknown as [Lab, Lab];
  // A white disc in a deep sky is a moon: where the day is kept dark the high sun stays gold.
  const gold = dark ? smooth(4, 14, alt) : 0;
  const disc = mix(whiteDisc, lab("#ffd27c"), gold * 0.85);
  const halo = mix(whiteHalo, lab("#ffa94a"), gold * 0.9);
  const up = smooth(-1.2, 1.5, alt);
  const glare =
    up > 0.01
      ? stops([[0, halo, 0.9 * up], [0.035, halo, (dark ? 0.5 : 0.7) * up], [0.09, halo, (dark ? 0.26 : 0.42) * up], [0.2, halo, (dark ? 0.12 : 0.22) * up], [0.4, halo, (dark ? 0.045 : 0.09) * up], [0.7, halo, (dark ? 0.012 : 0.03) * up], [1, halo, 0]])
      : null;

  const [lit, shade] = keyed(CLOUD, alt) as unknown as [Lab, Lab];
  const moonTouch = mix(lit, lab("#6a7aa6"), moonlight * 0.5);
  const cloudLit = dark ? bound(moonTouch, 0.42, "under") : moonTouch;

  const [ground] = keyed(GROUND, alt) as unknown as [Lab];
  const horizon = air[5]!;
  const warm = glow ? mix(horizon, cap(body, 0.22), strength * 0.55) : horizon;
  const haze = dark ? [0.5, 0.68, 0.84] : [0.26, 0.46, 0.7];
  const land = haze.map((f) => hex(mix(warm, dark ? bound(ground, 0.05, "under") : ground, f)));

  const sky: Sky = {
    ms,
    dark,
    alt,
    dawn,
    day,
    sun: { x: side * Math.cos(s.dec) * Math.sin(s.hour), y: Math.sin(s.alt), hour: s.hour, dec: s.dec, disc: hex(disc), halo: hex(halo), show: smooth(-2.5, -0.6, alt) },
    moon: { x: side * Math.cos(m.dec) * Math.sin(m.hour), y: Math.sin(m.alt), hour: m.hour, dec: m.dec, alt: m.alt * DEG, lit: m.lit, age: m.age, show: smooth(-1.5, 2, m.alt * DEG) * lerp(1, 0.5, day), glow: moonUp * (1 - day) * (0.3 + 0.7 * m.lit) },
    air: air.map((c, i) => [AT[i]!, hex(c)]),
    glow,
    belt,
    glare,
    depth: keyed(DEPTH as unknown as readonly (readonly [number, number])[], alt)[0] - moonlight * 1.7,
    cloud: { lit: hex(cloudLit), shade: hex(dark ? bound(shade, 0.2, "under") : shade), alpha: lerp(0.5, 0.92, day) },
    land,
    mist: hex(mix(warm, lab("#ffffff"), dark ? 0.06 : 0.3), lerp(0.1, 0.34, day)),
    ground: hex(bound(mix(warm, ground, 0.95), dark ? 0.028 : lerp(0.03, 0.05, day), "under")),
    tone: { zenith: air[1]!, mid: air[3]!, horizon, warm: glow ? (dawn ? lab("#ffa88c") : lab("#ffa860")) : lab("#7fb4ff"), warmth: clamp(strength) },
  };
  return sky;
}

/** The sun's altitude, in degrees, under which the interface is dark whatever the user's mode. */
export const DARK_BELOW = -1;

/** The most light each of a deep sky's six colours may carry, so light text reads over all of it. */
const DEEP = [0.075, 0.085, 0.1, 0.11, 0.122, 0.14];
/** The least light each of an airy sky's colours carries, so dark text does. */
const AIRY = [0.42, 0.45, 0.5, 0.55, 0.6, 0.6];
