import { TAU, clamp, profileMax, spanAt, type Point } from "./geometry";
import { stellaMark } from "@/theme/brand";
import { N, C, BLEED, SHAPES } from "./shapes";
import type { EyePoseName } from "./eyes";

export type StellaCharacterState =
  | "idle"
  | "listening"
  | "thinking"
  | "working"
  | "writing"
  | "searching"
  | "reading"
  | "loading"
  | "generating"
  | "speaking"
  | "uploading"
  | "downloading"
  | "happy"
  | "celebrate"
  | "confused"
  | "sad"
  | "sleeping"
  | "waking"
  | "powering-down";

export type StellaCharacterShape = keyof typeof SHAPES;

export type Spring = { x: number; v: number; t: number };
export type Warp = (px: number, py: number) => Point;

export const spring = (v: number): Spring => ({ x: v, v: 0, t: v });
export const stepSpring = (s: Spring, w: number, z: number, dt: number) => {
  s.v += (-2 * z * w * s.v - w * w * (s.x - s.t)) * dt;
  s.x += s.v * dt;
  if (!Number.isFinite(s.x) || !Number.isFinite(s.v)) {
    s.x = s.t;
    s.v = 0;
  }
};
export const SUBSTEP = 1 / 120;

export const easeOutCubic = (t: number) => 1 - Math.pow(1 - t, 3);
export const easeOutBack = (t: number) =>
  1 + 2.70158 * Math.pow(t - 1, 3) + 1.70158 * Math.pow(t - 1, 2);
export const easeInOutCubic = (t: number) =>
  t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
export const smoothstep = (t: number) => t * t * (3 - 2 * t);

export const DOT_R = 22,
  DOT_X = 62,
  DOT_FUDGE = 1.02,
  DOT_STAGGER = 0.12;
export const DOTS_ZOOM = 1.5;

export const ZOOM_SMALL_PX = 44,
  ZOOM_LARGE_PX = 134;

export const MORPH_END = 0.62;

export const ENV_W = 14,
  ENV_Z = 1;
export const FADE_W = 11,
  FADE_Z = 1;

export const BOUNCE_ENTRY_MS = 260;
export const BOUNCE_RELEASE_MS = 220;

export const BOUNCE_SLOTS = [
  { x: C - DOT_X, r: DOT_R * DOT_FUDGE },
  { x: C, r: DOT_R },
  { x: C + DOT_X, r: DOT_R * DOT_FUDGE },
] as const;

export const VIEW_SPAN = C * 2 + BLEED * 2;

/** How far the dots zoom in at a box this wide: 1 at and below 44 px, 0 from 134 px. */
export const smallness = (boxW: number) =>
  1 -
  smoothstep(
    clamp((boxW - ZOOM_SMALL_PX) / (ZOOM_LARGE_PX - ZOOM_SMALL_PX), 0, 1),
  );

export const SQ_CYCLE = 1500;
export const SQ_SIGMA = 0.3;
const SQ_PINCH = 0.34;
const SQ_BULGE = 0.16;
export const SQ_LEAD = 0.62;
const SQ_LIFT = 0.052;
const SQ_TRAVEL = 1.78;
const SQ_TIP_RELIEF = 0.55;
export const SQ_FACE_GIVE = 0.62;

export function squeezeBand(now: number, startedAt: number): number {
  const p = ((((now - startedAt) / SQ_CYCLE) % 1) + 1) % 1;
  return SQ_TRAVEL - 2 * SQ_TRAVEL * p;
}

export function squeezeWarp(band: number, amount: number, scale = 1): Warp {
  const lead = band - SQ_LEAD;
  return (px, py) => {
    const ny = (py - C) / C;
    const a = (ny - band) / SQ_SIGMA;
    const b = (ny - lead) / SQ_SIGMA;
    const pinch = Math.exp(-a * a);
    const swell = Math.exp(-b * b);

    const ease = 1 - SQ_TIP_RELIEF * ny * ny * ny * ny;
    const k = amount * scale;
    const sx = 1 - (SQ_PINCH * pinch * ease - SQ_BULGE * swell) * k;
    return [C + (px - C) * sx, py - SQ_LIFT * C * swell * k];
  };
}

export const ACTIVITIES = [
  "dots",
  "twinkle",
  "scan",
  "turn",
  "radar",
  "progress",
  "squeeze",
  "standby",
] as const;
export type Activity = (typeof ACTIVITIES)[number];

export const ACTIVITY_OF: Partial<Record<StellaCharacterState, Activity>> = {
  thinking: "dots",
  working: "twinkle",
  writing: "twinkle",
  searching: "scan",
  reading: "turn",
  listening: "radar",
  speaking: "squeeze",
  loading: "squeeze",
  generating: "squeeze",
  uploading: "progress",
  downloading: "progress",
  sleeping: "standby",
  "powering-down": "standby",
};

export const BODY_R: Record<Activity, number> = {
  dots: DOT_R,
  twinkle: C,
  scan: C * 0.94,
  turn: C,
  radar: C * 0.94,
  progress: C * 0.78,
  squeeze: C,
  standby: C,
};

export const POSES: Record<StellaCharacterState, EyePoseName[]> = {
  idle: ["neutral", "open", "neutral", "curious"],
  listening: ["wide", "open", "neutral"],
  thinking: ["squint", "focus", "curious", "neutral"],
  working: ["focus", "squint", "neutral"],
  writing: ["focus", "neutral"],
  searching: ["focus", "curious", "wide", "neutral"],
  reading: ["focus", "squint"],
  loading: ["neutral", "open"],
  generating: ["neutral", "focus"],
  speaking: ["open", "happy", "neutral"],
  uploading: ["focus", "neutral"],
  downloading: ["focus", "neutral"],
  happy: ["happy", "open", "happy", "neutral"],
  celebrate: ["star", "happy", "star"],
  confused: ["curious", "squint", "wide"],
  sad: ["sad", "sleepy", "sad"],
  sleeping: ["sleepy"],
  waking: ["sleepy", "open", "neutral"],
  "powering-down": ["sleepy"],
};

export const POSE_EVERY: Record<StellaCharacterState, [number, number]> = {
  idle: [9000, 16000],
  listening: [2800, 5000],
  thinking: [2000, 3600],
  working: [1800, 3200],
  writing: [2400, 4200],
  searching: [1000, 1800],
  reading: [2200, 3800],
  loading: [4000, 8000],
  generating: [3000, 6000],
  speaking: [1400, 2600],
  uploading: [3000, 6000],
  downloading: [3000, 6000],
  happy: [2500, 4500],
  celebrate: [1200, 2400],
  confused: [2200, 3800],
  sad: [4000, 7000],
  sleeping: [6000, 10000],
  waking: [800, 1400],
  "powering-down": [6000, 9000],
};

export const BLINK_EVERY: Record<StellaCharacterState, [number, number] | null> = {
  idle: [6000, 14000],
  listening: [3000, 7000],
  thinking: [3500, 7000],
  working: [2800, 5500],
  writing: [3000, 6000],
  searching: [1600, 4000],
  reading: [3000, 6000],
  loading: [5000, 9000],
  generating: [4000, 8000],
  speaking: [2500, 5000],
  uploading: [4000, 8000],
  downloading: [4000, 8000],
  happy: [2500, 5000],
  celebrate: [2200, 4500],
  confused: [2800, 5500],
  sad: [4000, 8000],
  sleeping: null,
  waking: [900, 1600],
  "powering-down": null,
};

/** A blink: the lids close on `blink`'s spring toward this, and open again after `BLINK_HOLD_MS`. */
export const BLINK_CLOSED = 0.06;
export const BLINK_HOLD_MS = 78;

/** Each spring's [stiffness, damping ratio]; the rig steps them every `SUBSTEP`. */
export const RIG_SPRINGS = {
  shapeMix: [10, 1],
  blink: [26, 1],
  eyeSize: [9, 0.85],
  gaze: [13, 1],
  bobX: [3.5, 1],
  bobY: [4, 1],
  breathe: [6, 0.9],
} as const satisfies Record<string, readonly [number, number]>;

/** How long a pose takes to morph into the next one the mark picks in `state`. */
export const posePickMs = (state: StellaCharacterState) =>
  state === "searching" || state === "celebrate" ? 110 : 170;
export const STATE_POSE_MS = 200;

const FACE_TUNE: Partial<
  Record<StellaCharacterState, [number, number, number]>
> = {
  idle: [1, 1, 1],
  listening: [1.08, 1.03, 1.06],
  thinking: [0.97, 0.98, 0.94],
  working: [0.98, 1, 0.96],
  writing: [0.96, 0.98, 0.95],
  searching: [1.02, 1.02, 1],
  reading: [0.96, 0.96, 0.98],
  speaking: [1.04, 1.02, 1.02],
  happy: [1.05, 1.02, 1],
  celebrate: [1.12, 1.04, 1.08],
  confused: [1.03, 1.05, 1],
  sad: [0.94, 0.98, 0.92],
  sleeping: [0.9, 0.98, 0.85],
  "powering-down": [0.9, 0.98, 0.85],
};
const FACE_DEFAULT: [number, number, number] = [1, 1, 1];
export const faceTune = (state: StellaCharacterState) =>
  FACE_TUNE[state] ?? FACE_DEFAULT;

export const INKS: Record<"aurora" | "vivid", [string, number][]> = {
  aurora: [
    [stellaMark.aurora[0], 0],
    [stellaMark.aurora[1], 0.25],
    [stellaMark.aurora[2], 0.5],
    [stellaMark.aurora[3], 0.75],
    [stellaMark.aurora[4], 1],
  ],

  vivid: [
    [stellaMark.vivid[0], 0],
    [stellaMark.vivid[1], 0.22],
    [stellaMark.vivid[2], 0.45],
    [stellaMark.vivid[3], 0.68],
    [stellaMark.vivid[4], 1],
  ],
};

/** The idle drift the body's springs follow at `time` (ms): bob in viewBox units, breathe as a scale. */
export function ambientTargets(time: number) {
  return {
    bobX: Math.sin(time * 0.00042) * 2.6 + Math.sin(time * 0.001) * 0.9,
    bobY: Math.sin(time * 0.00058) * 2.0 + Math.sin(time * 0.0013) * 0.7,
    breathe: 1 + 0.013 * Math.sin(time * 0.0016),
  };
}

/** The glow's own slow pulse, a scale on top of the body's. */
export const glowPulse = (t: number) => 1 + 0.05 * Math.sin(t * 0.0011);

/** The body's opacity while it stands by (`w` the standby weight). */
export const standbyAlpha = (t: number, w: number) =>
  1 - (0.3 + 0.18 * Math.sin(t * 0.0016)) * w;

/** The body's sway while it shows progress, in degrees (`w` its weight). */
export const swayDegrees = (t: number, w: number) => Math.sin(t * 0.0009) * 3 * w;

const RING_COS = new Float64Array(N);
const RING_SIN = new Float64Array(N);
const RING_SHIMMER_SIN = new Float64Array(N);
const RING_SHIMMER_COS = new Float64Array(N);
for (let i = 0; i < N; i++) {
  const th = (i / N) * TAU;
  RING_COS[i] = Math.cos(th);
  RING_SIN[i] = Math.sin(th);
  RING_SHIMMER_SIN[i] = Math.sin(th * 3);
  RING_SHIMMER_COS[i] = Math.cos(th * 3);
}

/**
 * The body's outline: `base` (morphing from `from` by the eased `mix` while `mixing`), with the
 * idle shimmer (`shimmerAmp`) and the twinkle's sweeping bulge (`twinkleW`, swept from
 * `sweepStart`), scaled so its farthest point is `C`. Written into `out` (N points).
 */
export function buildActivityRing(
  base: Float64Array,
  from: Float64Array,
  mix: number,
  shimmerAmp: number,
  now: number,
  sweepStart: number,
  twinkleW: number,
  work: Float64Array,
  out: Point[],
): Point[] {
  const mixing = mix < 0.999;
  const m = easeInOutCubic(clamp(mix, 0, 1));
  const shimmerPhase = now * 0.0009;
  const sweep = ((now - sweepStart) / 1900) * TAU;
  const twinkling = twinkleW > 0.004;
  const shimmerSin = shimmerAmp ? Math.sin(shimmerPhase) : 0;
  const shimmerCos = shimmerAmp ? Math.cos(shimmerPhase) : 0;

  for (let i = 0; i < N; i++) {
    let r = mixing ? from[i] + (base[i] - from[i]) * m : base[i];
    if (shimmerAmp) {
      const wobble =
        RING_SHIMMER_SIN[i] * shimmerCos + RING_SHIMMER_COS[i] * shimmerSin;
      r *= 1 + shimmerAmp * wobble;
    }
    if (twinkling) {
      const th = (i / N) * TAU;
      let d = Math.abs(((((th - sweep) % TAU) + TAU) % TAU) - Math.PI);
      d = Math.PI - d;
      const g = Math.exp(-(d * d) / (2 * 0.55 * 0.55));
      r *= 1 + 0.17 * twinkleW * g;
    }
    work[i] = r;
  }
  const max = profileMax(work) || 1;
  const k = C / max;
  for (let i = 0; i < N; i++) {
    const r = work[i] * k;
    const p = out[i];
    p[0] = C + RING_COS[i] * r;
    p[1] = C + RING_SIN[i] * r;
  }
  return out;
}

/** The two side dots while thinking (`w` the dots weight): where each sits, its scale and opacity. */
export function sideDots(w: number) {
  const xs = [C - DOT_X, C + DOT_X];
  return [0, 1].map((i) => {
    const k = clamp((w - i * DOT_STAGGER) / (1 - i * DOT_STAGGER), 0, 1);
    if (k <= 0.004) return null;
    const app = easeOutCubic(k),
      spread = easeOutBack(k);
    return {
      x: C + (xs[i] - C) * spread,
      y: C,
      scale: (DOT_R * app * DOT_FUDGE) / C,
      opacity: app,
    };
  });
}

/** One turn of the body while reading: a step from ray to ray, then a hold. */
export const TURN_MS = 1300;
/** One look left and back right while searching, with a hold at each side. */
export const SCAN_MS = 2200;

const phaseOf = (t: number, period: number) => (((t / period) % 1) + 1) % 1;

/**
 * Reading, `t` ms into its loop: the outline steps 60° (one ray to the next, so the star lands on
 * itself) while the ink and eyes stay upright, dipping slightly as it goes, then holds. `angle` in
 * radians, `scale` on the body, `eyeLift` in viewBox units.
 */
export function turnAt(t: number) {
  const p = phaseOf(t, TURN_MS);
  const moveEnd = 0.62;
  if (p >= moveEnd) return { angle: 0, scale: 1, eyeLift: 0 };
  const u = p / moveEnd;
  const bell = Math.sin(Math.PI * u);
  return { angle: easeInOutCubic(u) * (TAU / 6), scale: 1 - 0.045 * bell, eyeLift: -2.5 * bell };
}

/**
 * Searching, `t` ms into its loop: the body leans and hops across to one side while the eyes
 * look that way, holds, then crosses back. `tx`/`ty`/`gazeX`/`gazeY` in viewBox units, `rotDeg`
 * in degrees.
 */
export function scanAt(t: number) {
  const p = phaseOf(t, SCAN_MS);
  let dir = 1;
  let hop = 0;
  if (p < 0.26) {
    const u = p / 0.26;
    dir = 1 - 2 * easeInOutCubic(u);
    hop = Math.sin(Math.PI * u);
  } else if (p < 0.5) dir = -1;
  else if (p < 0.76) {
    const u = (p - 0.5) / 0.26;
    dir = -1 + 2 * easeInOutCubic(u);
    hop = Math.sin(Math.PI * u);
  }
  return { tx: dir * 15, ty: -7 * hop, rotDeg: dir * 10, gazeX: dir * 19, gazeY: -4 + 2.5 * Math.abs(dir) };
}

/** `ring` turned `angle` radians about the mark's centre, into `out`. */
export function turnRing(ring: readonly Point[], angle: number, out: Point[]): Point[] {
  const ca = Math.cos(angle),
    sa = Math.sin(angle);
  for (let i = 0; i < ring.length; i++) {
    const dx = ring[i][0] - C,
      dy = ring[i][1] - C;
    out[i][0] = C + dx * ca - dy * sa;
    out[i][1] = C + dx * sa + dy * ca;
  }
  return out;
}

/** The three rings spreading out from the body while listening (`from` the body's radius). */
export function radarRings(w: number, t: number, from: number) {
  return [0, 1, 2].map((i) => {
    const p = (((t / 1500 + i / 3) % 1) + 1) % 1;
    return {
      r: from * 0.72 + (C * 1.2 - from * 0.72) * p,
      strokeWidth: 4.2 * (1 - p * 0.55),
      opacity: w * (1 - p) * 0.75,
    };
  });
}

/** The progress arc going round while uploading or downloading. */
export function progressArc(w: number, t: number, startedAt: number) {
  const r = C * 1.06;
  const circ = TAU * r;
  const p = clamp(((t - startedAt) / 2600) % 1, 0, 1);
  return {
    r,
    strokeWidth: 5,
    dash: [circ * 0.28, circ * 0.72] as const,
    dashOffset: -circ * p,
    opacity: w * 0.9,
  };
}

export type Particle = {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  max: number;
  r: number;
  rot: number;
  vr: number;
};

export function spawnParticles(
  count: number,
  rand: (a: number, b: number) => number,
): Particle[] {
  return Array.from({ length: count }, () => {
    const a = rand(0, TAU),
      sp = rand(70, 210);
    return {
      x: C,
      y: C,
      vx: Math.cos(a) * sp,
      vy: Math.sin(a) * sp - 40,
      life: 0,
      max: rand(0.5, 1.05),
      r: rand(5, 13),
      rot: rand(0, 360),
      vr: rand(-260, 260),
    };
  });
}

/** Moves `p` on by `dt` seconds; false once it has burnt out. Its look is `particleLook(p)`. */
export function stepParticle(p: Particle, dt: number): boolean {
  p.life += dt;
  if (p.life >= p.max) return false;
  p.vx *= 1 - 1.6 * dt;
  p.vy = p.vy * (1 - 1.6 * dt) + 150 * dt;
  p.x += p.vx * dt;
  p.y += p.vy * dt;
  p.rot += p.vr * dt;
  return true;
}

export function particleLook(p: Particle) {
  const u = p.life / p.max;
  return {
    alpha: u < 0.12 ? u / 0.12 : Math.pow(1 - (u - 0.12) / 0.88, 1.7),
    size: p.r * (1 - u * 0.45),
  };
}

/** Where the face's eyes sit and how big they are, before the gaze moves them. */
export function eyeLayout(
  face: { dx: number; dy: number; rx: number; ry: number },
  state: StellaCharacterState,
  eyeSize: number,
  blink: number,
) {
  const [fSize, fGap, fHeight] = faceTune(state);
  return {
    socketX: C + face.dx,
    socketY: C + face.dy - face.ry * 0.05,
    half: face.rx * 0.42 * fGap,
    ew: face.rx * 0.78 * fSize * eyeSize,
    eh: face.ry * 0.62 * fSize * fHeight * eyeSize * Math.max(blink, 0.04),
  };
}

/**
 * Places the two eyes (pose `pts`, unit-sized) on the body outline `ring`, gazing by `gaze` and
 * lifted by `lift`, kept inside the outline, warped by `warp` when the body is squeezed. Writes
 * into `out` (two EYE_N-point buffers).
 */
export function placeEyes(
  layout: ReturnType<typeof eyeLayout>,
  pts: readonly Point[],
  ring: readonly Point[],
  gazeX: number,
  gazeY: number,
  lift: number,
  warp: Warp | null,
  out: Point[][],
): Point[][] {
  const { socketX, socketY, half, ew, eh } = layout;
  const [l, r] = spanAt(ring, socketY + gazeY, [C, C]);
  for (let i = 0; i < 2; i++) {
    const dir = i === 0 ? -1 : 1;
    let cx = socketX + dir * half + gazeX;
    const cy = socketY + gazeY + lift;
    cx = clamp(cx, l + ew * 0.8, r - ew * 0.8);
    const placed = out[i];
    for (let k = 0; k < pts.length; k++) {
      const px = cx + pts[k][0] * ew;
      const py = cy + pts[k][1] * eh;
      const o = placed[k];
      if (warp) {
        const [fx, fy] = warp(px, py);
        o[0] = fx;
        o[1] = fy;
      } else {
        o[0] = px;
        o[1] = py;
      }
    }
  }
  return out;
}

