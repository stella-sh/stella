import { TAU, clamp, lerpRing, type Point } from "@/ui/stella-character/geometry";
import { C, N, ORB_RING, SHAPES, VIEW_CENTER } from "@/ui/stella-character/shapes";
import { EYE_POSES, lerpPose, type EyePoseName } from "@/ui/stella-character/eyes";
import {
  ACTIVITY_OF,
  BLINK_CLOSED,
  BLINK_EVERY,
  BLINK_HOLD_MS,
  BODY_R,
  BOUNCE_ENTRY_MS,
  BOUNCE_RELEASE_MS,
  BOUNCE_SLOTS,
  DOTS_ZOOM,
  ENV_W,
  ENV_Z,
  FADE_W,
  FADE_Z,
  MORPH_END,
  POSE_EVERY,
  POSES,
  RIG_SPRINGS,
  SCAN_MS,
  SQ_CYCLE,
  SQ_FACE_GIVE,
  SQ_LEAD,
  SQ_SIGMA,
  STATE_POSE_MS,
  SUBSTEP,
  TURN_MS,
  ambientTargets,
  buildActivityRing,
  easeInOutCubic,
  eyeLayout,
  placeEyes,
  posePickMs,
  progressArc,
  radarRings,
  scanAt,
  sideDots,
  smallness,
  spring,
  squeezeBand,
  squeezeWarp,
  stepSpring,
  turnAt,
  turnRing,
  type Activity,
  type Spring,
  type StellaCharacterShape,
  type StellaCharacterState,
  type Warp,
} from "@/ui/stella-character/rig-model";
import { WORKING_DOTS_CYCLE_MS, WORKING_DOTS_STAGGER, workingDotsFrame, type WorkingDotsFrame } from "@stella/contracts/working-dots-bounce";

/** How long a change of activity or shape takes to settle before the mark loops in place. */
export const TRANSITION_MS = 1000;
/** How long the eyes take to settle on a new state's first pose. */
export const EYE_INTRO_MS = 400;

/** One dimming breath while standing by (the rig's 0.0016 rad/ms, on the 30 and 60 fps grids). */
export const STANDBY_BREATH_MS = 3933 + 1 / 3;
const SQUEEZE_PERIOD = SQ_CYCLE;
export const TWINKLE_MS = 1900;
export const PROGRESS_MS = 2600;
/** The listening rings: three a third of a cycle apart, so their drawing repeats every third. */
export const RADAR_IMAGE_MS = 500;

/** Each activity's loops repeat within its `period`; `sway` turns the body, `pulse` breathes the glow. */
export const TIMING: Record<Activity, { period: number; pulse: number; sway: number }> = {
  dots: { period: WORKING_DOTS_CYCLE_MS, pulse: 0, sway: 0 },
  twinkle: { period: TWINKLE_MS * 3, pulse: TWINKLE_MS * 3, sway: 0 },
  scan: { period: SCAN_MS * 2, pulse: SCAN_MS * 2, sway: 0 },
  turn: { period: TURN_MS * 2, pulse: TURN_MS * 2, sway: 0 },
  radar: { period: 5500, pulse: 5500, sway: 0 },
  progress: { period: PROGRESS_MS * 6, pulse: PROGRESS_MS * 2, sway: PROGRESS_MS * 3 },
  squeeze: { period: SQUEEZE_PERIOD * 4, pulse: SQUEEZE_PERIOD * 4, sway: 0 },
  standby: { period: STANDBY_BREATH_MS * 3, pulse: STANDBY_BREATH_MS * 1.5, sway: 0 },
};

/** The glow's slow pulse and the body's sway, each over its own period. */
const pulseAt = (tau: number, period: number) => (period ? 1 + 0.05 * Math.sin((tau / period) * TAU) : 1);
const swayAt = (tau: number, period: number) => (period ? Math.sin((tau / period) * TAU) * 3 : 0);
/** The standby dimming at `tau` into it (the rig's 0.0016 rad/ms). */
const standbyAt = (tau: number, w: number) => 1 - (0.3 + 0.18 * Math.sin((tau / TIMING.standby.period) * 3 * TAU)) * w;

/**
 * A window of the idle drift that loops back on itself with the least jump, on the 30 fps grid:
 * the drift's sines never share a period, so the loop is the window where they all come closest
 * (1885 steps at 30 fps = 62833.333... ms, verified against a 45–90 s grid search).
 */
export const AMBIENT_WINDOW_MS = (1885 * 100) / 3;
const restPulseAt = (tau: number) => 1 + 0.05 * Math.sin(tau * 0.0011);

export const BOUNCE_EASE = cubicBezier(0.22, 1, 0.36, 1);

function cubicBezier(x1: number, y1: number, x2: number, y2: number) {
  const bx = (t: number) => 3 * x1 * t * (1 - t) ** 2 + 3 * x2 * t * t * (1 - t) + t ** 3;
  const by = (t: number) => 3 * y1 * t * (1 - t) ** 2 + 3 * y2 * t * t * (1 - t) + t ** 3;
  return (x: number) => {
    if (x <= 0) return 0;
    if (x >= 1) return 1;
    let lo = 0,
      hi = 1;
    for (let i = 0; i < 24; i++) {
      const mid = (lo + hi) / 2;
      if (bx(mid) < x) lo = mid;
      else hi = mid;
    }
    return by((lo + hi) / 2);
  };
}

export type Bounce = { lift: number; sx: number; sy: number; opacity: number };
const STILL_BOUNCE: Bounce = { lift: 0, sx: 1, sy: 1, opacity: 1 };

/** Where the mark is drawn, in the rig's viewBox units. */
export type Look = {
  zoom: number;
  glow: { tx: number; ty: number; scale: number; alpha: number } | null;
  /** The working dots' bounce per slot (left dot, body and glow, right dot). */
  bounce: [Bounce, Bounce, Bounce] | null;
  dots: (ReturnType<typeof sideDots>[number])[];
  rings: ReturnType<typeof radarRings>;
  arc: ReturnType<typeof progressArc> | null;
  ring: Point[];
  body: { tx: number; ty: number; rot: number; sx: number; sy: number; alpha: number };
  sweep: { y1: number; y2: number; opacity: number } | null;
  eyes: Point[][] | null;
};

export type EyeState = { from: readonly Point[]; to: readonly Point[]; mix: number; blink: number };

export function bounceAt(slot: number, local: number): WorkingDotsFrame | null {
  const delay = BOUNCE_ENTRY_MS + slot * WORKING_DOTS_STAGGER * WORKING_DOTS_CYCLE_MS;
  const u = local - delay;
  return u < 0 ? null : workingDotsFrame((u / WORKING_DOTS_CYCLE_MS) % 1);
}

export const bounceTransform = (slot: number, zoom: number, b: Bounce) => {
  const { x, r } = BOUNCE_SLOTS[slot]!;
  const ox = VIEW_CENTER + (x - VIEW_CENTER) * zoom;
  const oy = VIEW_CENTER + (C + r - VIEW_CENTER) * zoom;
  const lift = b.lift * 2 * r * zoom;
  return { ox, oy, lift, sx: b.sx, sy: b.sy };
};

function mulberry(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const seedOf = (s: string) => {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
};

const BLINK_CURVES = new Map<number, readonly number[]>();

/** The blink's lids from its start, sampled every `stepMs`, until they are open again. */
export function blinkCurve(stepMs: number): readonly number[] {
  const key = Math.round(stepMs * 1000);
  const cached = BLINK_CURVES.get(key);
  if (cached) return cached;
  const s = spring(1);
  s.t = BLINK_CLOSED;
  const out = [1];
  let t = 0;
  for (let k = 1; k < 200; k++) {
    const until = k * stepMs;
    while (t < until - 1e-9) {
      const h = Math.min(SUBSTEP * 1000, until - t);
      if (t < BLINK_HOLD_MS && t + h >= BLINK_HOLD_MS) {
        const pre = BLINK_HOLD_MS - t;
        if (pre > 0) stepSpring(s, RIG_SPRINGS.blink[0], RIG_SPRINGS.blink[1], pre / 1000);
        s.t = 1;
        const rest = h - pre;
        if (rest > 0) stepSpring(s, RIG_SPRINGS.blink[0], RIG_SPRINGS.blink[1], rest / 1000);
      } else stepSpring(s, RIG_SPRINGS.blink[0], RIG_SPRINGS.blink[1], h / 1000);
      t += h;
    }
    out.push(s.x);
    if (t > BLINK_HOLD_MS && Math.abs(s.x - 1) < 0.002 && Math.abs(s.v) < 0.01) {
      out[out.length - 1] = 1;
      break;
    }
  }
  const frozen = Object.freeze(out);
  BLINK_CURVES.set(key, frozen);
  return frozen;
}

export type EyeStep = { readonly from: EyePoseName; readonly to: EyePoseName; readonly mix: number; readonly blink: number };

const STEADY_EYE_STEPS = new Map<EyePoseName, EyeStep>();
const steadyEyeStep = (pose: EyePoseName): EyeStep => {
  let step = STEADY_EYE_STEPS.get(pose);
  if (!step) {
    step = Object.freeze({ from: pose, to: pose, mix: 1, blink: 1 });
    STEADY_EYE_STEPS.set(pose, step);
  }
  return step;
};

const EYE_SCHEDULES = new Map<string, readonly EyeStep[]>();

/**
 * A loop of the eyes' poses and blinks for `state`, every `stepMs`, from a schedule seeded by the
 * state so the same state always plays the same loop. It starts and ends on the state's first pose.
 * When `alignSteps` is given, the loop's length is an exact multiple of `alignSteps` so eye motion
 * can compose with an activity's body loop in one `FlipSlot` without drift.
 */
export function eyeSchedule(state: StellaCharacterState, stepMs: number, alignSteps?: number): readonly EyeStep[] {
  const key = `${state}|${Math.round(stepMs * 1000)}|${alignSteps ?? 0}`;
  const cached = EYE_SCHEDULES.get(key);
  if (cached) return cached;
  const pool = POSES[state] ?? POSES.idle;
  const blinks = BLINK_EVERY[state];
  const every = POSE_EVERY[state] ?? POSE_EVERY.idle;
  if (pool.length < 2 && !blinks) {
    const out = Object.freeze([steadyEyeStep(pool[0]!)]);
    EYE_SCHEDULES.set(key, out);
    return out;
  }
  const rand = mulberry(seedOf(state));
  const pick = (a: number, b: number) => a + rand() * (b - a);
  const grid = (ms: number) => Math.max(1, Math.round(ms / stepMs));
  const baseWindow = alignSteps ? Math.max(alignSteps, Math.round(grid(20000) / alignSteps) * alignSteps) : grid(36000);
  const poseSteps = grid(posePickMs(state));
  const curve = blinkCurve(stepMs);
  const poseAt: { at: number; to: number }[] = [];
  let idx = 0;
  let t = grid(pick(every[0], every[1]));
  if (pool.length > 1) {
    while (t < baseWindow) {
      idx = (idx + 1 + Math.floor(rand() * (pool.length - 1))) % pool.length;
      poseAt.push({ at: t, to: idx });
      t += grid(pick(every[0], every[1]));
    }
    if (idx !== 0) {
      poseAt.push({ at: t, to: 0 });
      t += grid(every[0]);
    }
  }
  const rawLength = Math.max(t, baseWindow);
  const length = alignSteps ? Math.ceil(rawLength / alignSteps) * alignSteps : rawLength;
  const blinkAt: number[] = [];
  if (blinks) for (let b = grid(pick(blinks[0], blinks[1])); b + curve.length < length; b += grid(pick(blinks[0], blinks[1]))) blinkAt.push(b);
  const steps: EyeStep[] = new Array(length);
  const stepPool = new Map<string, EyeStep>();
  let from = 0,
    to = 0,
    start = -Infinity,
    pi = 0,
    bi = 0;
  for (let k = 0; k < length; k++) {
    if (pi < poseAt.length && poseAt[pi]!.at === k) {
      from = to;
      to = poseAt[pi]!.to;
      start = k;
      pi++;
    }
    while (bi < blinkAt.length && blinkAt[bi]! + curve.length <= k) bi++;
    const b = bi < blinkAt.length && k >= blinkAt[bi]! ? curve[k - blinkAt[bi]!]! : 1;
    const mix = k - start >= poseSteps ? 1 : easeInOutCubic((k - start) / poseSteps);
    if (mix >= 1 && b === 1) {
      steps[k] = steadyEyeStep(pool[to]!);
    } else {
      const fPose = mix >= 1 ? pool[to]! : pool[from]!;
      const tPose = pool[to]!;
      const mVal = mix >= 1 ? 1 : mix;
      const sk = `${fPose}|${tPose}|${mVal}|${b}`;
      let entry = stepPool.get(sk);
      if (!entry) {
        entry = Object.freeze({ from: fPose, to: tPose, mix: mVal, blink: b });
        stepPool.set(sk, entry);
      }
      steps[k] = entry;
    }
  }
  const frozen = Object.freeze(steps);
  EYE_SCHEDULES.set(key, frozen);
  if (EYE_SCHEDULES.size > 48) EYE_SCHEDULES.delete(EYE_SCHEDULES.keys().next().value!);
  return frozen;
}

export const eyeStepPoints = (s: EyeStep): readonly Point[] =>
  s.mix >= 1 ? EYE_POSES[s.to] : lerpPose(EYE_POSES[s.from], EYE_POSES[s.to], s.mix);

const activityOf = (s: StellaCharacterState): Activity | null => ACTIVITY_OF[s] ?? null;

/**
 * The rig's motion as a model that can be read at any time: springs that settle after a change,
 * and the loops each activity plays from when it started, so what the engine plays from a given
 * point can be drawn ahead of time.
 */
export class MarkSim {
  state: StellaCharacterState;
  shapeName: StellaCharacterShape;
  shape = SHAPES.star;
  shapeFrom = SHAPES.star;
  readonly size: number;
  readonly stepMs: number;

  time = 0;
  env: Spring = spring(0);
  fade: Spring = spring(1);
  shapeMix: Spring = spring(1);
  blink: Spring = spring(1);
  activity: Activity | null;
  prevActivity: Activity | null = null;
  activityStart = 0;
  prevActivityStart = 0;
  ambientStart = 0;
  bounceStart: number | null = null;
  release: { at: number; from: Bounce[] } | null = null;
  /** The eyes since the last change: settling onto the state's first pose, then its loop from `loopAt` (resolved lazily). */
  eyes: { from: readonly Point[]; at: number; loopAt: number; loop?: readonly EyeStep[] };

  constructor(state: StellaCharacterState, shape: StellaCharacterShape, size: number, stepMs: number, now: number) {
    this.state = state;
    this.shapeName = shape;
    this.shape = this.shapeFrom = SHAPES[shape] ?? SHAPES.star;
    this.size = size;
    this.stepMs = stepMs;
    this.time = now;
    this.activity = activityOf(state);
    this.env = spring(this.activity ? 1 : 0);
    this.activityStart = this.ambientStart = now - TRANSITION_MS;
    if (this.activity === "dots") this.bounceStart = this.activityStart;
    const pool = POSES[state] ?? POSES.idle;
    this.eyes = { from: EYE_POSES[pool[0]!], at: now - EYE_INTRO_MS, loopAt: now };
  }

  /** Grows the state's activity in from the bare body, as a freshly mounted mark does. */
  enter(t: number) {
    this.env = { x: 0, v: 0, t: this.activity ? 1 : 0 };
    this.activityStart = t;
    this.bounceStart = this.activity === "dots" ? t : null;
  }

  clone(): MarkSim {
    const c = Object.create(MarkSim.prototype) as MarkSim;
    Object.assign(c, this);
    c.env = { ...this.env };
    c.fade = { ...this.fade };
    c.shapeMix = { ...this.shapeMix };
    c.blink = { ...this.blink };
    c.eyes = { ...this.eyes };
    return c;
  }

  /**
   * A copy whose clock reads 0 now, its other times kept relative to now to a thousandth of a
   * millisecond: the same motion from the same place then draws the same, wherever the clock
   * happened to stand (each freshly mounted mark draws the same strip).
   */
  rebased(): MarkSim {
    const c = this.clone();
    const t0 = this.time;
    const r = (v: number) => Math.round((v - t0) * 1000) / 1000;
    c.time = 0;
    c.activityStart = r(this.activityStart);
    c.prevActivityStart = r(this.prevActivityStart);
    c.ambientStart = r(this.ambientStart);
    if (this.bounceStart !== null) c.bounceStart = r(this.bounceStart);
    if (this.release) c.release = { ...this.release, at: r(this.release.at) };
    c.eyes = { ...this.eyes, at: r(this.eyes.at), loopAt: r(this.eyes.loopAt) };
    return c;
  }

  /** Everything `look` reads, for a sim at time 0 (`rebased`): two sims with the same one draw the same. */
  signature(): string {
    const shapeName = (shape: typeof this.shape) =>
      shape === SHAPES.star ? "star" : shape === SHAPES.orb ? "orb" : (Object.keys(SHAPES).find((k) => SHAPES[k as StellaCharacterShape] === shape) ?? "");
    const spring = (s: Spring) => [s.x, s.v, s.t];
    return JSON.stringify([
      this.time, this.state, this.shapeName, shapeName(this.shape), shapeName(this.shapeFrom), this.size, this.stepMs,
      spring(this.env), spring(this.fade), spring(this.shapeMix), spring(this.blink),
      this.activity, this.prevActivity, this.activityStart, this.prevActivityStart, this.ambientStart, this.bounceStart, this.release,
      this.eyes.from, this.eyes.at, this.eyes.loopAt,
    ]);
  }

  advance(to: number) {
    const dt = to - this.time;
    if (dt <= 0) return;
    if (dt > 4000) {
      for (const s of [this.env, this.fade, this.shapeMix, this.blink]) {
        s.x = s.t;
        s.v = 0;
      }
    } else {
      const sub = Math.max(1, Math.ceil(dt / 1000 / SUBSTEP));
      const h = dt / 1000 / sub;
      for (let i = 0; i < sub; i++) {
        stepSpring(this.env, ENV_W, ENV_Z, h);
        stepSpring(this.fade, FADE_W, FADE_Z, h);
        stepSpring(this.shapeMix, RIG_SPRINGS.shapeMix[0], RIG_SPRINGS.shapeMix[1], h);
        stepSpring(this.blink, RIG_SPRINGS.blink[0], RIG_SPRINGS.blink[1], h);
      }
    }
    this.time = to;
    if (this.fade.x > 0.996) this.prevActivity = null;
  }

  /** The eyes' pose and lids at `t`. */
  eyeAt(t: number): { pts: readonly Point[]; blink: number } {
    const e = this.eyes;
    if (t >= e.loopAt) {
      const loop = (e.loop ??= eyeSchedule(this.state, this.stepMs));
      const k = Math.floor((t - e.loopAt) / this.stepMs + 1e-6) % loop.length;
      const s = loop[k]!;
      return { pts: eyeStepPoints(s), blink: s.blink };
    }
    const pool = POSES[this.state] ?? POSES.idle;
    const m = clamp((t - e.at) / STATE_POSE_MS, 0, 1);
    return { pts: m >= 1 ? EYE_POSES[pool[0]!] : lerpPose(e.from, EYE_POSES[pool[0]!], easeInOutCubic(m)), blink: this.blink.x };
  }

  bounceAt(slot: number, t: number): Bounce {
    if (this.bounceStart !== null) {
      const f = bounceAt(slot, t - this.bounceStart);
      if (f) return { lift: f.lift, sx: f.scaleX, sy: f.scaleY, opacity: 1 };
    }
    const r = this.release;
    if (r && t - r.at < BOUNCE_RELEASE_MS) {
      const k = BOUNCE_EASE((t - r.at) / BOUNCE_RELEASE_MS);
      const f = r.from[slot]!;
      return { lift: f.lift * (1 - k), sx: f.sx + (1 - f.sx) * k, sy: f.sy + (1 - f.sy) * k, opacity: 1 };
    }
    return STILL_BOUNCE;
  }

  /** Moves to `next` at `t`, as the rig's `setState`; false when nothing changes. */
  setState(next: StellaCharacterState, t: number, loopAt: number): boolean {
    if (next === this.state) return false;
    this.advance(t);
    const eye = this.eyeAt(t);
    const nextActivity = activityOf(next);
    if (nextActivity !== this.activity) {
      if (this.activity && this.env.x > 0.02) {
        this.prevActivity = this.activity;
        this.prevActivityStart = this.activityStart;
        this.fade = { x: 0, v: 0, t: 1 };
      } else {
        this.prevActivity = null;
        this.fade = { x: 1, v: 0, t: 1 };
      }
      if (!nextActivity) this.ambientStart = t;
      if (nextActivity === "dots") {
        this.bounceStart = t;
      } else if (this.bounceStart !== null) {
        this.release = { at: t, from: [0, 1, 2].map((s) => this.bounceAt(s, t)) };
        this.bounceStart = null;
      }
      this.activity = nextActivity;
      this.activityStart = t;
    }
    this.env.t = nextActivity ? 1 : 0;
    this.state = next;
    this.blink = { x: eye.blink, v: 0, t: 1 };
    this.eyes = { from: eye.pts, at: t, loopAt };
    return true;
  }

  setShape(name: StellaCharacterShape, t: number): boolean {
    const next = SHAPES[name];
    if (!next || next === this.shape) return false;
    this.advance(t);
    this.shapeFrom = this.shape;
    this.shape = next;
    this.shapeName = name;
    this.shapeMix = { x: 0, v: 0, t: 1 };
    return true;
  }

  /** Restarts the eyes' loop at `loopAt`, settling there from where they are at `t`. */
  restartEyes(t: number, loopAt: number) {
    this.advance(t);
    const eye = this.eyeAt(t);
    this.blink = { x: eye.blink, v: 0, t: 1 };
    this.eyes = { ...this.eyes, from: eye.pts, at: t, loopAt };
  }

  weightOf(name: Activity) {
    const e = clamp(this.env.x, 0, 1);
    const f = clamp(this.fade.x, 0, 1);
    if (name === this.activity) return e * f;
    if (name === this.prevActivity) return e * (1 - f);
    return 0;
  }

  /** How far into `name`'s loops the mark is at `t`. */
  clockOf(name: Activity, t: number) {
    return t - (name === this.activity ? this.activityStart : this.prevActivityStart);
  }

  look(t: number, opts: { eyes?: boolean } = {}): Look {
    this.advance(t);
    const act = clamp(this.env.x, 0, 1);
    const rest = 1 - act;
    const w = (a: Activity) => this.weightOf(a);
    const wDots = w("dots"),
      wTwinkle = w("twinkle"),
      wScan = w("scan"),
      wTurn = w("turn"),
      wRadar = w("radar"),
      wProgress = w("progress"),
      wSqueeze = w("squeeze"),
      wStandby = w("standby");

    let band = 0;
    let warp: Warp | null = null,
      faceWarp: Warp | null = null;
    if (wSqueeze > 0.004) {
      band = squeezeBand(this.clockOf("squeeze", t), 0);
      warp = squeezeWarp(band, wSqueeze);
      faceWarp = squeezeWarp(band, wSqueeze, SQ_FACE_GIVE);
    }
    const morph = clamp(wDots / MORPH_END, 0, 1);
    let layoutRing: Point[];
    if (morph >= 1) {
      layoutRing = ORB_RING;
    } else if (this.shapeMix.x >= 0.999 && wTwinkle <= 0.004) {
      layoutRing = morph <= 0 ? this.shape.ring : lerpRing(this.shape.ring, ORB_RING, easeInOutCubic(morph));
    } else {
      const twinkleClock = wTwinkle > 0.004 ? this.clockOf("twinkle", t) : 0;
      const ring = buildActivityRing(
        this.shape.profile,
        this.shapeFrom.profile,
        this.shapeMix.x,
        0,
        twinkleClock,
        0,
        wTwinkle,
        new Float64Array(N),
        Array.from({ length: N }, (): Point => [0, 0]),
      );
      layoutRing = morph <= 0 ? ring : lerpRing(ring, ORB_RING, easeInOutCubic(morph));
    }
    const turn = wTurn > 0.004 ? turnAt(this.clockOf("turn", t)) : null;
    const bodyRing = turn && turn.angle ? turnRing(layoutRing, turn.angle * wTurn, layoutRing.map((): Point => [0, 0])) : layoutRing;
    const finalRing = warp ? bodyRing.map(([x, y]) => warp!(x, y)) : bodyRing;

    const radiusOf = (a: Activity | null) => (a ? BODY_R[a] : C);
    const f = clamp(this.fade.x, 0, 1);
    const bodyR = this.activity ? radiusOf(this.activity) * f + (this.prevActivity ? radiusOf(this.prevActivity) : radiusOf(this.activity)) * (1 - f) : C;
    const ambient = ambientTargets(t - this.ambientStart);
    const scale = rest * ambient.breathe + (bodyR / C) * act;
    let sx = scale,
      sy = scale;
    let tx = C + ambient.bobX * rest;
    let ty = C + ambient.bobY * rest;
    let rot = 0;
    let alpha = 1;
    let gazeX = 0,
      gazeY = 0,
      eyeLift = ambient.bobY * rest * 0.25;
    if (turn) {
      const k = 1 + (turn.scale - 1) * wTurn;
      sx *= k;
      sy *= k;
      eyeLift += turn.eyeLift * wTurn;
    }
    if (wScan > 0.004) {
      const scan = scanAt(this.clockOf("scan", t));
      tx += scan.tx * wScan;
      ty += scan.ty * wScan;
      rot += scan.rotDeg * wScan;
      gazeX = scan.gazeX * wScan;
      gazeY = scan.gazeY * wScan;
    }
    if (wSqueeze > 0.004) {
      const inside = Math.exp(-(band * band) / (2 * 0.72 * 0.72));
      sy *= 1 + 0.04 * inside * wSqueeze;
      sx *= 1 - 0.014 * inside * wSqueeze;
      ty -= C * 0.01 * inside * wSqueeze;
    }
    if (wStandby > 0.004) alpha *= standbyAt(this.clockOf("standby", t), wStandby);
    if (wProgress > 0.004) rot += swayAt(this.clockOf("progress", t), TIMING.progress.sway) * wProgress;

    let pulse = 0;
    let pulseW = 0;
    for (const a of [this.activity, this.prevActivity]) {
      const wa = a ? w(a) : 0;
      if (a && wa > 0) {
        pulse += pulseAt(this.clockOf(a, t), TIMING[a].pulse) * wa;
        pulseW += wa;
      }
    }
    pulse += restPulseAt(t - this.ambientStart) * rest;
    pulseW += rest;
    pulse = pulseW > 0 ? pulse / pulseW : 1;

    let eyes: Point[][] | null = null;
    if (opts.eyes !== false && wDots <= 0.5) {
      const eye = this.eyeAt(t);
      eyes = placeEyes(
        eyeLayout(this.shape.face, this.state, 1, eye.blink),
        eye.pts,
        layoutRing,
        gazeX,
        gazeY,
        eyeLift,
        faceWarp,
        [0, 1].map(() => Array.from({ length: eye.pts.length }, (): Point => [0, 0])),
      );
    }

    const bouncing = this.bounceStart !== null || (this.release !== null && t - this.release.at < BOUNCE_RELEASE_MS);
    return {
      zoom: 1 + (DOTS_ZOOM - 1) * wDots * smallness(this.size),
      glow: { tx, ty, scale: (rest * ambient.breathe + act * (bodyR / C)) * pulse, alpha: 0.55 + 0.45 * wTwinkle },
      bounce: bouncing ? ([0, 1, 2].map((s) => this.bounceAt(s, t)) as [Bounce, Bounce, Bounce]) : null,
      dots: wDots > 0.004 ? sideDots(wDots) : [],
      rings: wRadar > 0.004 ? radarRings(wRadar, this.clockOf("radar", t), bodyR) : [],
      arc: wProgress > 0.004 ? progressArc(wProgress, this.clockOf("progress", t), 0) : null,
      ring: finalRing,
      body: { tx, ty, rot, sx, sy, alpha },
      sweep: warp ? { y1: C + (band - SQ_LEAD * 0.5) * C - SQ_SIGMA * C * 1.5, y2: C + (band - SQ_LEAD * 0.5) * C + SQ_SIGMA * C * 1.5, opacity: wSqueeze } : null,
      eyes,
    };
  }
}

export { standbyAt, swayAt, pulseAt, restPulseAt };
