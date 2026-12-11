import { stellaMark } from "../../theme/brand";
import { fixed } from "../../theme/fixed";
import {
  clamp,
  toPath,
  polyPath,
  lerpRing,
  type Point,
} from "./geometry";
import {
  N,
  C,
  BLEED,
  VIEWBOX,
  VIEW_CENTER,
  SHAPES,
  ORB_RING,
  SPARKLE_PATH,
} from "./shapes";
import { EYE_N, EYE_POSES, lerpPose, type EyePoseName } from "./eyes";
import {
  ACTIVITY_OF,
  BLINK_CLOSED,
  BLINK_EVERY,
  BLINK_HOLD_MS,
  RIG_SPRINGS,
  BODY_R,
  BOUNCE_ENTRY_MS,
  BOUNCE_RELEASE_MS,
  BOUNCE_SLOTS,
  DOTS_ZOOM,
  ENV_W,
  ENV_Z,
  FADE_W,
  FADE_Z,
  INKS,
  MORPH_END,
  POSE_EVERY,
  POSES,
  SQ_CYCLE,
  SQ_FACE_GIVE,
  SQ_LEAD,
  SQ_SIGMA,
  STATE_POSE_MS,
  SUBSTEP,
  VIEW_SPAN,
  ambientTargets,
  buildActivityRing,
  easeInOutCubic,
  eyeLayout,
  glowPulse,
  particleLook,
  placeEyes,
  posePickMs,
  progressArc,
  radarRings,
  scanAt,
  sideDots,
  smallness as smallnessAt,
  spawnParticles,
  spring,
  squeezeBand,
  squeezeWarp,
  standbyAlpha,
  stepParticle,
  stepSpring,
  swayDegrees,
  turnAt,
  turnRing,
  type Activity,
  type Particle as ParticleState,
  type StellaCharacterShape,
  type StellaCharacterState,
  type Warp,
} from "./rig-model";
import {
  WORKING_DOTS_CYCLE_MS,
  WORKING_DOTS_STAGGER,
  sampleWorkingDots,
  workingDotsReducedOpacity,
  type WorkingDotsFrame,
} from "@stella/contracts/working-dots-bounce";

export type { StellaCharacterShape, StellaCharacterState };
export { ACTIVITIES } from "./rig-model";

export interface CreateStellaMarkOptions {
  size?: number | null;
  state?: StellaCharacterState;
  shape?: StellaCharacterShape;

  ink?: "aurora" | "vivid";

  flat?: string | null;

  eyeColor?: string;
  glow?: boolean;
  core?: boolean;
  followPointer?: boolean;
  interactive?: boolean;
  paused?: boolean;
  paintOnCreate?: boolean;

  visibilityGate?: boolean;
  maxFps?: number;
  /** Cap for the idle drift's cadence (blinks, poses and gestures keep `maxFps`). Where each
   *  drawn step costs a whole frame (Rune's phone app), the sub-pixel drift needs only a few. */
  ambientMaxFps?: number;
}

export interface StellaMarkHandle {
  el: HTMLElement;
  readonly state: StellaCharacterState;
  setState(state: StellaCharacterState): void;
  readonly shape: StellaCharacterShape;
  setShape(shape: StellaCharacterShape): void;
  setGaze(p: { x: number; y: number } | null): void;
  sparkle(count?: number): void;
  pause(): void;
  resume(): void;
  destroy(): void;
}

type Particle = ParticleState & { el: SVGPathElement | null };

const SVGNS = "http://www.w3.org/2000/svg";

let vsyncMs = 0;
const noteVsyncSample = (ms: number) => {
  if (ms >= 3 && ms <= 50) vsyncMs = ms;
};

const AMBIENT_EDGE_SPEED = 2e-5;
const AMBIENT_STEP_DEVICE_PX = 0.05;
const AMBIENT_MAX_INTERVAL_MS = 80;

const rand = (a: number, b: number) => a + Math.random() * (b - a);

const REDUCED_SAMPLES = 24;

function bounceOrigin(slot: number, zoom: number) {
  const { x, r } = BOUNCE_SLOTS[slot];
  const at = (u: number) => (50 + ((u - VIEW_CENTER) * zoom * 100) / VIEW_SPAN).toFixed(3);
  return `${at(x)}% ${at(C + r)}%`;
}

function bounceTransform(slot: number, zoom: number, f: WorkingDotsFrame) {
  const lift = (f.lift * 2 * BOUNCE_SLOTS[slot].r * zoom * 100) / VIEW_SPAN;
  return (
    `translateY(${(-lift).toFixed(3)}%) ` +
    `scale(${f.scaleX.toFixed(4)}, ${f.scaleY.toFixed(4)})`
  );
}

const bounceKeyframeCache = new Map<string, Keyframe[]>();
function bounceKeyframes(
  slot: number,
  zoom: number,
  reduced: boolean,
): Keyframe[] {
  const key = `${slot}:${zoom.toFixed(3)}:${reduced}`;
  let frames = bounceKeyframeCache.get(key);
  if (frames) return frames;
  if (reduced) {
    frames = Array.from({ length: REDUCED_SAMPLES + 1 }, (_, i) => ({
      offset: i / REDUCED_SAMPLES,
      opacity: workingDotsReducedOpacity(i / REDUCED_SAMPLES),
    }));
  } else {
    const samples = sampleWorkingDots();
    frames = samples.map((f, i) => ({
      offset: i / (samples.length - 1),
      transform: bounceTransform(slot, zoom, f),
    }));
  }
  bounceKeyframeCache.set(key, frames);
  return frames;
}

let uid = 0;

export function createStellaMark(
  host: HTMLElement,
  opts: CreateStellaMarkOptions = {},
): StellaMarkHandle {
  const o = {
    size: null as number | null,
    state: "idle" as StellaCharacterState,
    shape: "star" as StellaCharacterShape,
    ink: "aurora" as "aurora" | "vivid",
    flat: null as string | null,
    eyeColor: "var(--stella-mark-bg, #101014)",
    glow: true,
    core: true,
    followPointer: false,
    interactive: false,
    paused: false,
    visibilityGate: true,
    maxFps: null as number | null,
    ambientMaxFps: null as number | null,
    ...opts,
  };
  const maxFps =
    o.maxFps && o.maxFps > 0 ? o.maxFps : o.size && o.size <= 48 ? 30 : 60;
  const frameIntervalMs = 1000 / maxFps;
  const ambientFloorMs =
    o.ambientMaxFps && o.ambientMaxFps > 0 ? 1000 / o.ambientMaxFps : 0;
  const FRAME_SLACK_MS = 1.5;
  const id = `sm${++uid}`;
  const reduced =
    typeof matchMedia === "function" &&
    matchMedia("(prefers-reduced-motion: reduce)").matches;

  const svg = document.createElementNS(SVGNS, "svg");
  svg.setAttribute("viewBox", VIEWBOX);
  svg.setAttribute("aria-hidden", "true");
  svg.style.cssText =
    "display:block;position:relative;width:100%;height:auto;overflow:visible;user-select:none";

  const frameEl = document.createElement("span");
  frameEl.setAttribute("aria-hidden", "true");
  frameEl.style.cssText =
    "display:block;position:relative;width:100%;contain:layout style;will-change:transform";
  if (o.size) {
    frameEl.style.width = `${o.size}px`;
    frameEl.style.height = `${o.size}px`;
    svg.style.height = `${o.size}px`;
  }
  const zoomGs: SVGGElement[] = [];
  const layer = () => {
    const el = document.createElement("span");
    el.style.cssText =
      "position:absolute;inset:0;display:block;pointer-events:none";
    const layerSvg = document.createElementNS(SVGNS, "svg");
    layerSvg.setAttribute("viewBox", VIEWBOX);
    layerSvg.style.cssText =
      "display:block;width:100%;height:100%;overflow:visible";
    const g = document.createElementNS(SVGNS, "g");
    layerSvg.appendChild(g);
    el.appendChild(layerSvg);
    zoomGs.push(g);
    return { el, g };
  };

  const defs = document.createElementNS(SVGNS, "defs");
  const clip = document.createElementNS(SVGNS, "clipPath");
  clip.id = `${id}-clip`;
  const clipPath = document.createElementNS(SVGNS, "path");
  clip.appendChild(clipPath);
  defs.appendChild(clip);

  const stops = INKS[o.ink] ?? null;
  if (stops && !o.flat) {
    const g = document.createElementNS(SVGNS, "linearGradient");
    g.id = `${id}-ink`;
    g.setAttribute("gradientUnits", "userSpaceOnUse");
    g.setAttribute("x1", String(C));
    g.setAttribute("y1", String(C * 1.86));
    g.setAttribute("x2", String(C));
    g.setAttribute("y2", String(C * 0.14));
    for (const [color, offset] of stops) {
      const s = document.createElementNS(SVGNS, "stop");
      s.setAttribute("offset", String(offset));
      s.setAttribute("stop-color", color);
      g.appendChild(s);
    }
    defs.appendChild(g);
  }
  if (o.core) {
    const g = document.createElementNS(SVGNS, "radialGradient");
    g.id = `${id}-core`;
    g.setAttribute("gradientUnits", "userSpaceOnUse");
    g.setAttribute("cx", String(C));
    g.setAttribute("cy", String(C));
    g.setAttribute("r", String(C * 0.92));
    for (const [op, off] of [
      [0.26, 0],
      [0.09, 0.32],
      [0, 1],
    ]) {
      const s = document.createElementNS(SVGNS, "stop");
      s.setAttribute("offset", String(off));
      s.setAttribute("stop-color", fixed.white);
      s.setAttribute("stop-opacity", String(op));
      g.appendChild(s);
    }
    defs.appendChild(g);
  }
  if (o.glow) {
    const g = document.createElementNS(SVGNS, "radialGradient");
    g.id = `${id}-glow`;
    for (const [color, op, off] of [
      [stellaMark.aurora[2], 0.26, 0],
      [stellaMark.aurora[0], 0.1, 0.55],
      [stellaMark.aurora[0], 0, 1],
    ] as const) {
      const s = document.createElementNS(SVGNS, "stop");
      s.setAttribute("offset", String(off));
      s.setAttribute("stop-color", o.flat ? "var(--fg)" : color);
      s.setAttribute("stop-opacity", String(op));
      g.appendChild(s);
    }
    defs.appendChild(g);
  }
  svg.appendChild(defs);

  const hit = document.createElementNS(SVGNS, "rect");
  hit.setAttribute("x", String(-BLEED));
  hit.setAttribute("y", String(-BLEED));
  hit.setAttribute("width", String(C * 2 + BLEED * 2));
  hit.setAttribute("height", String(C * 2 + BLEED * 2));
  hit.setAttribute("fill", "none");
  hit.setAttribute("pointer-events", o.interactive ? "all" : "none");
  svg.appendChild(hit);

  const zoomG = document.createElementNS(SVGNS, "g");
  svg.appendChild(zoomG);
  zoomGs.push(zoomG);

  const under: HTMLSpanElement[] = [];
  const over: HTMLSpanElement[] = [];

  let glowEl: SVGCircleElement | null = null;
  let glowWrap: HTMLSpanElement | null = null;
  if (o.glow) {
    const l = layer();
    under.push(l.el);
    glowWrap = l.el;
    glowEl = document.createElementNS(SVGNS, "circle");
    glowEl.setAttribute("cx", String(C));
    glowEl.setAttribute("cy", String(C));
    glowEl.setAttribute("r", String(C * 1.02));
    glowEl.setAttribute("fill", `url(#${id}-glow)`);
    l.g.appendChild(glowEl);
  }

  const inkFill = o.flat
    ? "var(--fg)"
    : stops
      ? `url(#${id}-ink)`
      : "var(--fg)";

  const dotLayers = [layer(), layer()];
  const dots = dotLayers.map((l) => {
    under.push(l.el);
    const p = document.createElementNS(SVGNS, "path");
    p.setAttribute("d", toPath(ORB_RING));
    p.setAttribute("fill", inkFill);
    p.style.display = "none";
    l.g.appendChild(p);
    return p;
  });

  const rings = Array.from({ length: 4 }, () => {
    const c = document.createElementNS(SVGNS, "circle");
    c.setAttribute("cx", String(C));
    c.setAttribute("cy", String(C));
    c.setAttribute("r", String(0));
    c.setAttribute("fill", "none");
    c.setAttribute("stroke", o.flat || !stops ? "var(--fg)" : stops[2][0]);
    c.style.display = "none";
    zoomG.appendChild(c);
    return c;
  });

  const bodyG = document.createElementNS(SVGNS, "g");
  const body = document.createElementNS(SVGNS, "path");
  body.setAttribute("fill", inkFill);
  bodyG.appendChild(body);
  let coreEl: SVGPathElement | null = null;
  if (o.core) {
    coreEl = document.createElementNS(SVGNS, "path");
    coreEl.setAttribute("fill", `url(#${id}-core)`);
    bodyG.appendChild(coreEl);
  }

  const sweepGrad = document.createElementNS(SVGNS, "linearGradient");
  sweepGrad.id = `${id}-sweep`;
  sweepGrad.setAttribute("gradientUnits", "userSpaceOnUse");
  sweepGrad.setAttribute("x1", String(C));
  sweepGrad.setAttribute("x2", String(C));
  for (const [op, off] of [
    [0, 0],
    [0.4, 0.5],
    [0, 1],
  ]) {
    const st = document.createElementNS(SVGNS, "stop");
    st.setAttribute("offset", String(off));
    st.setAttribute("stop-color", fixed.white);
    st.setAttribute("stop-opacity", String(op));
    sweepGrad.appendChild(st);
  }
  defs.appendChild(sweepGrad);
  const sweepG = document.createElementNS(SVGNS, "g");
  sweepG.setAttribute("clip-path", `url(#${id}-clip)`);
  sweepG.style.display = "none";
  const sweepRect = document.createElementNS(SVGNS, "rect");
  sweepRect.setAttribute("x", String(-BLEED));
  sweepRect.setAttribute("y", String(-BLEED));
  sweepRect.setAttribute("width", String(C * 2 + BLEED * 2));
  sweepRect.setAttribute("height", String(C * 2 + BLEED * 2));
  sweepRect.setAttribute("fill", `url(#${id}-sweep)`);
  sweepG.appendChild(sweepRect);
  bodyG.appendChild(sweepG);

  const eyeG = document.createElementNS(SVGNS, "g");
  eyeG.setAttribute("clip-path", `url(#${id}-clip)`);
  const eyes = [0, 1].map(() => {
    const p = document.createElementNS(SVGNS, "path");
    p.setAttribute("fill", o.eyeColor);
    eyeG.appendChild(p);
    return p;
  });
  bodyG.appendChild(eyeG);
  const bodyLayer = layer();
  over.push(bodyLayer.el);
  bodyLayer.g.appendChild(bodyG);

  const bounceTargets: [HTMLSpanElement, number][] = [
    [dotLayers[0].el, 0],
    [bodyLayer.el, 1],
    [dotLayers[1].el, 2],
  ];
  if (glowWrap) bounceTargets.unshift([glowWrap, 1]);

  const burstLayer = layer();
  over.push(burstLayer.el);
  const burstG = burstLayer.g;

  frameEl.append(...under, svg, ...over);
  host.appendChild(frameEl);

  let state = o.state;
  let shapeName = o.shape;
  let shape = SHAPES[shapeName] ?? SHAPES.star;
  let shapeFrom = shape;
  const shapeMix = spring(1);

  const env = spring(0);
  const fade = spring(1);
  const blink = spring(1);
  const eyeSize = spring(1);
  const gazeX = spring(0),
    gazeY = spring(0);
  const bobX = spring(0),
    bobY = spring(0);
  const breathe = spring(1);

  let activity: Activity | null = ACTIVITY_OF[state] ?? null;
  let prevActivity: Activity | null = null;
  let activityStart = 0;

  let poseCur: Point[] = EYE_POSES.neutral,
    poseFrom: Point[] = EYE_POSES.neutral;
  let poseMix = 1,
    poseDur = 160,
    poseAt = 0,
    poseIdx = 0;
  let nextPoseAt = 0,
    nextBlinkAt = 0;

  let pointer: { x: number; y: number } | null = null;
  let paused = o.paused;
  let onscreen = true;
  let painted = false;
  let running = false,
    raf = 0,
    idleTimer = 0,
    last = 0,
    clock = 0,
    chainedAt = 0;
  let gapMs = frameIntervalMs - FRAME_SLACK_MS;
  let boxW = o.size ?? 28,
    measuredAt = -1e9;
  let lastPath = "",
    lastZoom = "";
  const lastEyePath = ["", ""];
  let decorHidden = false;
  let sweepShown = false,
    eyesHidden = false;
  let lastBodyTransform = "",
    lastGlowTransform = "";
  let lastBodyAlpha = -1,
    lastGlowAlpha = -1;
  let squeezeStart = 0;
  let particles: Particle[] = [];
  let destroyed = false;

  const suspended = () => paused || !onscreen;
  const smallness = () => smallnessAt(boxW);

  const weightOf = (name: Activity) => {
    const e = clamp(env.x, 0, 1);
    if (name === activity) return e * clamp(fade.x, 0, 1);
    if (name === prevActivity) return e * (1 - clamp(fade.x, 0, 1));
    return 0;
  };

  let bounce: Animation[] = [];
  function startBounce() {
    const zoom = 1 + (DOTS_ZOOM - 1) * smallness();
    for (const [el, slot] of bounceTargets) {
      el.style.transformOrigin = bounceOrigin(slot, zoom);
      const keyframes = bounceKeyframes(slot, zoom, reduced);
      const delay =
        BOUNCE_ENTRY_MS + slot * WORKING_DOTS_STAGGER * WORKING_DOTS_CYCLE_MS;
      const inner = el.firstElementChild;
      if (inner && reduced) {
        bounce.push(
          inner.animate(
            [{ opacity: 1 }, { opacity: keyframes[0].opacity as number }],
            { duration: delay, easing: "ease-in-out" },
          ),
        );
      }
      bounce.push(
        el.animate(keyframes, {
          duration: WORKING_DOTS_CYCLE_MS,
          delay,
          iterations: Infinity,
          easing: "linear",
        }),
      );
    }
  }
  function releaseBounce() {
    const from = bounceTargets.map(([el]) => {
      const cs = getComputedStyle(el);
      return { transform: cs.transform, opacity: cs.opacity };
    });
    for (const a of bounce) a.cancel();
    bounce = [];
    if (destroyed) return;
    bounceTargets.forEach(([el], i) => {
      el.animate([from[i], { transform: "none", opacity: 1 }], {
        duration: BOUNCE_RELEASE_MS,
        easing: "cubic-bezier(0.22, 1, 0.36, 1)",
      });
    });
  }
  function syncBounce() {
    const want = activity === "dots" && !destroyed;
    if (want && !bounce.length) startBounce();
    else if (!want && bounce.length) releaseBounce();
    const run = !suspended();
    for (const a of bounce) {
      if (run && a.playState === "paused") a.play();
      else if (!run && a.playState === "running") a.pause();
    }
  }

  function setPose(name: EyePoseName, dur = 160) {
    const next = EYE_POSES[name] ?? EYE_POSES.neutral;
    if (next === poseCur && poseMix >= 1) return;
    poseFrom = currentPosePoints();
    poseCur = next;
    poseMix = 0;
    poseDur = dur;
    poseAt = clock;
  }
  const currentPosePoints = (): Point[] =>
    poseMix >= 1
      ? poseCur
      : lerpPose(poseFrom, poseCur, easeInOutCubic(poseMix));

  function pickPose() {
    const pool = POSES[state] ?? POSES.idle;
    poseIdx =
      (poseIdx + 1 + Math.floor(Math.random() * (pool.length - 1))) %
      pool.length;
    setPose(pool[poseIdx], posePickMs(state));
  }

  function scheduleFace(now: number) {
    const every = POSE_EVERY[state] ?? POSE_EVERY.idle;
    nextPoseAt = now + rand(every[0], every[1]);
    const b = BLINK_EVERY[state];
    nextBlinkAt = b ? now + rand(b[0], b[1]) : Infinity;
  }

  function applyState(next: StellaCharacterState) {
    if (next === state) return;
    state = next;
    const nextActivity = ACTIVITY_OF[state] ?? null;
    if (nextActivity !== activity) {
      if (activity && env.x > 0.02) {
        prevActivity = activity;
        fade.x = 0;
        fade.v = 0;
        fade.t = 1;
      } else {
        prevActivity = null;
        fade.x = 1;
        fade.v = 0;
        fade.t = 1;
      }
      activity = nextActivity;
      activityStart = clock;
      if (nextActivity === "squeeze") squeezeStart = clock;
    }
    const pool = POSES[state] ?? POSES.idle;
    poseIdx = 0;
    setPose(pool[0], STATE_POSE_MS);
    scheduleFace(clock);
    if (state === "celebrate") burst(18);
    syncBounce();
    wake();
  }

  function burst(count = 16) {
    if (reduced) return;
    for (const p of spawnParticles(count, rand)) particles.push({ ...p, el: null });
    wake();
  }

  function stepParticles(dt: number) {
    if (!particles.length) return;
    const next: Particle[] = [];
    for (const p of particles) {
      if (!stepParticle(p, dt)) {
        p.el?.remove();
        continue;
      }
      const { alpha, size } = particleLook(p);
      if (!p.el) {
        p.el = document.createElementNS(SVGNS, "path");
        p.el.setAttribute("d", SPARKLE_PATH);
        p.el.setAttribute("fill", inkFill);
        burstG.appendChild(p.el);
      }
      p.el.setAttribute("opacity", alpha.toFixed(3));
      p.el.setAttribute(
        "transform",
        `translate(${p.x.toFixed(1)} ${p.y.toFixed(1)}) rotate(${p.rot.toFixed(1)}) scale(${size.toFixed(2)})`,
      );
      next.push(p);
    }
    particles = next;
  }

  const workProfile = new Float64Array(N);
  const workRing = Array.from({ length: N }, (): Point => [0, 0]);
  const warpedRing = Array.from({ length: N }, (): Point => [0, 0]);
  const turnedRing = Array.from({ length: N }, (): Point => [0, 0]);
  const eyeBuf = [
    Array.from({ length: EYE_N }, (): Point => [0, 0]),
    Array.from({ length: EYE_N }, (): Point => [0, 0]),
  ];

  function buildRing(now: number, twinkleW: number): Point[] {
    return buildActivityRing(
      shape.profile,
      shapeFrom.profile,
      shapeMix.x,
      paused || reduced ? 0 : 0.012 * (1 - twinkleW),
      now,
      activityStart,
      twinkleW,
      workProfile,
      workRing,
    );
  }

  function requestNext(now: number, remainingMs: number, inFrame = true) {
    const p = vsyncMs;
    const vsyncs = p > 0 ? Math.ceil(remainingMs / p - 0.02) : 1;
    if (vsyncs <= 1) {
      chainedAt = inFrame ? now : 0;
      raf = requestAnimationFrame(frame);
      return;
    }
    const delay = (vsyncs - 0.5) * p - (performance.now() - now);
    raf = 0;
    chainedAt = 0;
    idleTimer = window.setTimeout(() => {
      idleTimer = 0;
      if (!destroyed) raf = requestAnimationFrame(frame);
    }, Math.max(0, delay));
  }

  function ambientIntervalMs(): number {
    const dpr =
      (typeof window !== "undefined" && window.devicePixelRatio) || 1;
    const speed = AMBIENT_EDGE_SPEED * (glowEl ? 2 : 1);
    return Math.min(
      AMBIENT_MAX_INTERVAL_MS,
      AMBIENT_STEP_DEVICE_PX / (speed * Math.max(boxW, 1) * dpr),
    );
  }

  function setAmbientTargets(time: number) {
    const a = ambientTargets(time);
    bobX.t = a.bobX;
    bobY.t = a.bobY;
    breathe.t = a.breathe;
  }

  function frame(now: number) {
    if (destroyed) return;
    raf = 0;
    if (chainedAt) noteVsyncSample(now - chainedAt);
    chainedAt = 0;
    if (last && now - last < gapMs) {
      if (suspended() && painted) {
        running = false;
        return;
      }
      requestNext(now, gapMs - (now - last));
      return;
    }
    const dtReal = Math.min((now - (last || now)) / 1000, 0.1);
    last = now;
    const dt = paused ? 0 : dtReal;
    clock += dt * 1000;
    const t = clock;

    if (!sizeObserver && now - measuredAt > 500) {
      measuredAt = now;
      setBoxW(frameEl.getBoundingClientRect().width);
    }

    env.t = activity ? 1 : 0;
    if (reduced) {
      env.x = env.t;
      fade.x = 1;
      shapeMix.x = 1;
      blink.x = 1;
      eyeSize.x = 1;
      gazeX.x = gazeX.t;
      gazeY.x = gazeY.t;
      bobX.x = 0;
      bobY.x = 0;
      breathe.x = 1;
    } else {
      const sub = Math.max(1, Math.ceil(dt / SUBSTEP)),
        h = dt / sub;
      for (let i = 0; i < sub; i++) {
        if (!paused) setAmbientTargets(t - dt * 1000 + (i + 1) * h * 1000);
        stepSpring(env, ENV_W, ENV_Z, h);
        stepSpring(fade, FADE_W, FADE_Z, h);
        stepSpring(shapeMix, ...RIG_SPRINGS.shapeMix, h);
        stepSpring(blink, ...RIG_SPRINGS.blink, h);
        stepSpring(eyeSize, ...RIG_SPRINGS.eyeSize, h);
        stepSpring(gazeX, ...RIG_SPRINGS.gaze, h);
        stepSpring(gazeY, ...RIG_SPRINGS.gaze, h);
        stepSpring(bobX, ...RIG_SPRINGS.bobX, h);
        stepSpring(bobY, ...RIG_SPRINGS.bobY, h);
        stepSpring(breathe, ...RIG_SPRINGS.breathe, h);
      }
    }
    if (fade.x > 0.996) prevActivity = null;
    if (poseMix < 1)
      poseMix = reduced ? 1 : clamp((t - poseAt) / poseDur, 0, 1);

    if (!paused && !reduced) {
      if (t >= nextPoseAt) {
        pickPose();
        const e = POSE_EVERY[state] ?? POSE_EVERY.idle;
        nextPoseAt = t + rand(e[0], e[1]);
      }
      if (t >= nextBlinkAt) {
        blink.x = 1;
        blink.t = BLINK_CLOSED;
        setTimeout(() => {
          blink.t = 1;
        }, BLINK_HOLD_MS);
        const b = BLINK_EVERY[state];
        nextBlinkAt = b ? t + rand(b[0], b[1]) : Infinity;
      }

      setAmbientTargets(t);
    }

    if (pointer) {
      const r = frameEl.getBoundingClientRect();
      if (r.width > 0) {
        const nx = clamp(
          (pointer.x - (r.left + r.width / 2)) / r.width,
          -0.9,
          0.9,
        );
        const ny = clamp(
          (pointer.y - (r.top + r.height / 2)) / r.height,
          -0.9,
          0.9,
        );
        const reach = Math.min(1, Math.hypot(nx, ny));
        const ang = Math.atan2(ny, nx);
        gazeX.t = Math.cos(ang) * reach * C * 0.085;
        gazeY.t = Math.sin(ang) * reach * C * 0.06;
      }
    } else {
      gazeX.t = 0;
      gazeY.t = 0;
    }

    const act = clamp(env.x, 0, 1);
    const wDots = weightOf("dots");
    const wTwinkle = weightOf("twinkle");
    const wScan = weightOf("scan");
    const wTurn = weightOf("turn");
    const wRadar = weightOf("radar");
    const wProgress = weightOf("progress");
    const wSqueeze = weightOf("squeeze");
    const wStandby = weightOf("standby");

    let band = 0;
    let warp: Warp | null = null,
      faceWarp: Warp | null = null;
    if (wSqueeze > 0.004) {
      band = squeezeBand(t, squeezeStart);
      warp = squeezeWarp(band, wSqueeze);
      faceWarp = squeezeWarp(band, wSqueeze, SQ_FACE_GIVE);
    }

    const ring = buildRing(t, wTwinkle);
    const morph = clamp(wDots / MORPH_END, 0, 1);
    const layoutRing =
      morph <= 0
        ? ring
        : morph >= 1
          ? ORB_RING
          : lerpRing(ring, ORB_RING, easeInOutCubic(morph));
    let finalRing = layoutRing;
    const turn = wTurn > 0.004 ? turnAt(t - activityStart) : null;
    if (turn && turn.angle) finalRing = turnRing(layoutRing, turn.angle * wTurn, turnedRing);
    if (warp) {
      for (let i = 0; i < N; i++) {
        const [wx, wy] = warp(finalRing[i][0], finalRing[i][1]);
        warpedRing[i][0] = wx;
        warpedRing[i][1] = wy;
      }
      finalRing = warpedRing;
    }
    const d = toPath(finalRing);
    if (d !== lastPath) {
      body.setAttribute("d", d);
      clipPath.setAttribute("d", d);
      coreEl?.setAttribute("d", d);
      lastPath = d;
    }
    if (warp) {
      const y = C + (band - SQ_LEAD * 0.5) * C;
      const h = SQ_SIGMA * C * 1.5;
      if (!sweepShown) {
        sweepG.style.display = "";
        sweepShown = true;
      }
      sweepG.style.opacity = wSqueeze.toFixed(3);
      sweepGrad.setAttribute("y1", (y - h).toFixed(1));
      sweepGrad.setAttribute("y2", (y + h).toFixed(1));
    } else if (sweepShown) {
      sweepG.style.display = "none";
      sweepShown = false;
    }

    const bodyR = activity
      ? (BODY_R[activity] ?? C) * clamp(fade.x, 0, 1) +
        (prevActivity ? (BODY_R[prevActivity] ?? C) : (BODY_R[activity] ?? C)) *
          (1 - clamp(fade.x, 0, 1))
      : C;
    const rest = 1 - act;
    const scale = rest * breathe.x + (bodyR / C) * act;
    let scaleX = scale,
      scaleY = scale;
    let tx = C + bobX.x * rest;
    let ty = C + bobY.x * rest;
    let rot = 0;
    let bodyAlpha = 1;
    let lookX = 0,
      lookY = 0,
      eyeLift = bobY.x * 0.25;
    if (turn) {
      const k = 1 + (turn.scale - 1) * wTurn;
      scaleX *= k;
      scaleY *= k;
      eyeLift += turn.eyeLift * wTurn;
    }
    if (wScan > 0.004) {
      const scan = scanAt(t - activityStart);
      tx += scan.tx * wScan;
      ty += scan.ty * wScan;
      rot += scan.rotDeg * wScan;
      lookX = scan.gazeX * wScan;
      lookY = scan.gazeY * wScan;
    }

    if (wSqueeze > 0.004) {
      const inside = Math.exp(-(band * band) / (2 * 0.72 * 0.72));
      scaleY *= 1 + 0.04 * inside * wSqueeze;
      scaleX *= 1 - 0.014 * inside * wSqueeze;
      ty -= C * 0.01 * inside * wSqueeze;
    }
    if (wStandby > 0.004)
      bodyAlpha *= standbyAlpha(t, wStandby);
    if (wProgress > 0.004) rot += swayDegrees(t, wProgress);

    const bodyTransform =
      `translate(${tx.toFixed(2)} ${ty.toFixed(2)}) rotate(${rot.toFixed(2)}) ` +
      `scale(${scaleX.toFixed(4)} ${scaleY.toFixed(4)}) translate(${-C} ${-C})`;
    if (bodyTransform !== lastBodyTransform) {
      bodyG.setAttribute("transform", bodyTransform);
      lastBodyTransform = bodyTransform;
    }
    const bodyAlphaQ = Math.round(bodyAlpha * 1000) / 1000;
    if (bodyAlphaQ !== lastBodyAlpha) {
      bodyG.style.opacity = bodyAlphaQ.toFixed(3);
      lastBodyAlpha = bodyAlphaQ;
    }

    if (glowEl) {
      const gl =
        (rest * breathe.x + act * (bodyR / C)) * glowPulse(t);
      const glowTransform = `translate(${tx.toFixed(2)} ${ty.toFixed(2)}) scale(${gl.toFixed(4)}) translate(${-C} ${-C})`;
      if (glowTransform !== lastGlowTransform) {
        glowEl.setAttribute("transform", glowTransform);
        lastGlowTransform = glowTransform;
      }
      const glowAlphaQ = Math.round((0.55 + 0.45 * wTwinkle) * 1000) / 1000;
      if (glowAlphaQ !== lastGlowAlpha) {
        glowEl.style.opacity = glowAlphaQ.toFixed(3);
        lastGlowAlpha = glowAlphaQ;
      }
    }

    const hideEyes = wDots > 0.5;
    if (hideEyes !== eyesHidden) {
      eyeG.style.display = hideEyes ? "none" : "";
      eyesHidden = hideEyes;
    }
    if (!hideEyes) {
      placeEyes(
        eyeLayout(shape.face, state, eyeSize.x, blink.x),
        currentPosePoints(),
        layoutRing,
        gazeX.x + lookX,
        gazeY.x + lookY,
        eyeLift,
        faceWarp,
        eyeBuf,
      );
      for (let i = 0; i < 2; i++) {
        const eyePath = polyPath(eyeBuf[i]);
        if (eyePath !== lastEyePath[i]) {
          eyes[i].setAttribute("d", eyePath);
          lastEyePath[i] = eyePath;
        }
      }
    }

    const decorActive =
      wDots > 0.004 || wRadar > 0.004 || wProgress > 0.004;
    if (decorActive || !decorHidden) {
      for (const r of rings) r.style.display = "none";
      for (const p of dots) p.style.display = "none";
      decorHidden = !decorActive;
    }

    if (wDots > 0.004) drawDots(wDots);
    if (wRadar > 0.004) drawRadar(wRadar, t, (bodyR / C) * C);
    if (wProgress > 0.004) drawProgress(wProgress, t);

    stepParticles(dt);

    const z = 1 + (DOTS_ZOOM - 1) * wDots * smallness();
    const zt =
      z === 1
        ? ""
        : `translate(${VIEW_CENTER} ${VIEW_CENTER}) scale(${z.toFixed(4)}) translate(${-VIEW_CENTER} ${-VIEW_CENTER})`;
    if (zt !== lastZoom) {
      for (const g of zoomGs) g.setAttribute("transform", zt);
      lastZoom = zt;
    }

    const settled =
      !particles.length &&
      Math.abs(env.x - env.t) < 0.001 &&
      Math.abs(env.v) < 0.001 &&
      poseMix >= 1 &&
      blink.t === 1 &&
      Math.abs(blink.x - 1) < 0.002 &&
      shapeMix.x > 0.999;
    painted = true;
    const dotsAtRest =
      activity === "dots" && !prevActivity && Math.abs(fade.x - 1) < 0.001;
    if (suspended() || (settled && (reduced || dotsAtRest))) {
      running = false;
      raf = 0;
      return;
    }
    const ambient =
      settled &&
      !reduced &&
      !paused &&
      !activity &&
      !prevActivity &&
      !pointer &&
      Math.abs(fade.x - fade.t) < 0.001 &&
      Math.abs(eyeSize.x - eyeSize.t) < 0.001 &&
      Math.abs(gazeX.x - gazeX.t) < 0.01 &&
      Math.abs(gazeY.x - gazeY.t) < 0.01 &&
      Math.abs(gazeX.v) < 0.05 &&
      Math.abs(gazeY.v) < 0.05;
    const interval = ambient
      ? Math.max(
          frameIntervalMs,
          Math.min(
            Math.max(ambientIntervalMs(), ambientFloorMs),
            Math.min(nextPoseAt, nextBlinkAt) - t,
          ),
        )
      : frameIntervalMs;
    gapMs = interval - FRAME_SLACK_MS;
    requestNext(now, gapMs);
  }

  function drawDots(w: number) {
    sideDots(w).forEach((d, i) => {
      if (!d) return;
      dots[i].style.display = "";
      dots[i].setAttribute(
        "transform",
        `translate(${d.x.toFixed(1)} ${d.y.toFixed(1)}) scale(${d.scale.toFixed(4)}) translate(${-C} ${-C})`,
      );
      dots[i].setAttribute("opacity", d.opacity.toFixed(3));
    });
  }

  function drawRadar(w: number, t: number, from: number) {
    radarRings(w, t, from).forEach((ring, i) => {
      const el = rings[i];
      el.style.display = "";
      el.setAttribute("r", ring.r.toFixed(1));
      el.setAttribute("stroke-width", ring.strokeWidth.toFixed(2));
      el.removeAttribute("stroke-dasharray");
      el.setAttribute("opacity", ring.opacity.toFixed(3));
    });
  }

  function drawProgress(w: number, t: number) {
    const arc = progressArc(w, t, activityStart);
    const track = rings[3];
    track.style.display = "";
    track.setAttribute("r", arc.r.toFixed(1));
    track.setAttribute("stroke-width", String(arc.strokeWidth));
    track.setAttribute(
      "stroke-dasharray",
      `${arc.dash[0].toFixed(1)} ${arc.dash[1].toFixed(1)}`,
    );
    track.setAttribute("stroke-dashoffset", arc.dashOffset.toFixed(1));
    track.setAttribute("stroke-linecap", "round");
    track.setAttribute("opacity", arc.opacity.toFixed(3));
  }

  function wake() {
    if (destroyed || (suspended() && painted)) return;
    if (running) {
      const normalGap = frameIntervalMs - FRAME_SLACK_MS;
      if (gapMs > normalGap) {
        gapMs = normalGap;
        if (idleTimer) {
          window.clearTimeout(idleTimer);
          idleTimer = 0;
          const now = performance.now();
          requestNext(now, Math.max(0, last + gapMs - now), false);
        }
      }
      return;
    }
    running = true;
    last = 0;
    gapMs = frameIntervalMs - FRAME_SLACK_MS;
    chainedAt = 0;
    raf = requestAnimationFrame(frame);
  }

  const onPointerMove = (e: PointerEvent) => {
    pointer = { x: e.clientX, y: e.clientY };
    wake();
  };
  const onPointerLeave = () => {
    pointer = null;
  };
  if (o.followPointer && !reduced) {
    window.addEventListener("pointermove", onPointerMove, { passive: true });
    document.documentElement.addEventListener("pointerleave", onPointerLeave);
  }

  const setBoxW = (w: number) => {
    if (!(w > 0) || Math.abs(w - boxW) < 0.5) return;
    boxW = w;
    wake();
  };

  let sizeObserver: ResizeObserver | null = null;
  if (typeof ResizeObserver === "function") {
    sizeObserver = new ResizeObserver((entries) => {
      setBoxW(entries[entries.length - 1]?.contentRect?.width ?? 0);
    });
    sizeObserver.observe(frameEl);
  }

  let viewObserver: IntersectionObserver | null = null;
  if (o.visibilityGate && typeof IntersectionObserver === "function") {
    viewObserver = new IntersectionObserver(
      (entries) => {
        const next = entries[entries.length - 1]?.isIntersecting ?? true;
        if (next === onscreen) return;
        onscreen = next;
        syncBounce();
        if (onscreen) {
          last = 0;
          wake();
        }
      },
      { rootMargin: "64px" },
    );
    viewObserver.observe(frameEl);
  }

  applyStateInitial();
  function applyStateInitial() {
    const pool = POSES[state] ?? POSES.idle;
    poseCur = poseFrom = EYE_POSES[pool[0]] ?? EYE_POSES.neutral;
    scheduleFace(0);
    if (activity === "squeeze") squeezeStart = 0;
    env.x = 0;
    env.t = activity ? 1 : 0;
  }
  syncBounce();
  if (o.paintOnCreate) {
    running = true;
    frame(performance.now());
  } else wake();

  return {
    el: frameEl,
    get state() {
      return state;
    },
    setState: (s: StellaCharacterState) => applyState(s),
    setShape(name: StellaCharacterShape) {
      const next = SHAPES[name];
      if (!next || next === shape) return;
      shapeFrom = shape;
      shape = next;
      shapeName = name;
      shapeMix.x = 0;
      shapeMix.v = 0;
      shapeMix.t = 1;
      wake();
    },
    get shape() {
      return shapeName;
    },
    setGaze(p: { x: number; y: number } | null) {
      pointer = p;
      wake();
    },
    sparkle: (n?: number) => burst(n),
    pause() {
      paused = true;
      syncBounce();
    },
    resume() {
      paused = false;
      syncBounce();
      last = 0;
      wake();
    },
    destroy() {
      destroyed = true;
      cancelAnimationFrame(raf);
      window.clearTimeout(idleTimer);
      for (const a of bounce) a.cancel();
      bounce = [];
      sizeObserver?.disconnect();
      viewObserver?.disconnect();
      window.removeEventListener("pointermove", onPointerMove);
      document.documentElement.removeEventListener(
        "pointerleave",
        onPointerLeave,
      );
      frameEl.remove();
    },
  };
}

export { SHAPES, C, VIEWBOX, squeezeBand, squeezeWarp, SQ_CYCLE };
