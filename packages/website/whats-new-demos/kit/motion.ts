// Time and motion for the What's New demos: a clock that only runs while the demo is on screen,
// springs fitted to the app's Liquid Glass morph, and `animate` that reduced motion collapses to
// the final frame.

export type Clock = {
  /** Resolves after `ms` of on-screen time (at once under reduced motion). */
  wait(ms: number): Promise<void>;
  /** Element.animate that follows the clock: paused off screen, the final frame under reduced motion. */
  animate(el: Element, frames: Keyframe[], options: KeyframeAnimationOptions & { duration: number }): Animation;
  readonly reduced: boolean;
  /** Apply visibility changes to the waits and their animations together. */
  sync(): void;
  /** Calls `draw(ms)` each frame for `duration` of on-screen time (ms since it started). */
  frames(duration: number, draw: (ms: number) => void): void;
  /** Stops every pending wait of this run (the loop restarts with a fresh clock). */
  cancel(): void;
};

type Waiter = { at: number; resolve: () => void };
type Drawer = { start: number; duration: number; last: number; draw: (ms: number) => void };

export function createClock(reduced: boolean, running: () => boolean): Clock {
  // Waits use the document timeline, just like WAAPI. No timer/animation drift after a
  // slow frame, and no 250 ms polling window in which hidden content still advances.
  const time = () => Number(document.timeline.currentTime ?? performance.now());
  let elapsed = 0;
  let since = time();
  let on = running();
  let cancelled = false;
  let frame = 0;
  const waiters: Waiter[] = [];
  // Per-frame drawing shares the waits' frame loop: it runs only while the demo is on screen,
  // resumes with it, and ends with the run, so nothing keeps asking for frames off screen.
  const drawers: Drawer[] = [];
  const animations = new Set<Animation>();
  const now = () => elapsed + (on ? Math.max(0, time() - since) : 0);
  const schedule = () => {
    if (!cancelled && on && (waiters.length || drawers.length) && !frame) frame = requestAnimationFrame(tick);
  };
  function tick() {
    frame = 0;
    const t = now();
    for (let i = drawers.length - 1; i >= 0; i--) {
      const d = drawers[i]!;
      const ms = Math.min(d.duration, t - d.start);
      if (ms !== d.last) d.draw((d.last = ms));
      if (ms >= d.duration) drawers.splice(i, 1);
    }
    for (let i = waiters.length - 1; i >= 0; i--) {
      const w = waiters[i]!;
      if (w.at <= t) { waiters.splice(i, 1); w.resolve(); }
    }
    schedule();
  }
  return {
    reduced,
    sync() {
      if (cancelled || on === running()) return;
      elapsed = now();
      since = time();
      on = running();
      for (const a of animations) {
        if (a.playState === "finished") continue;
        if (on) a.play(); else a.pause();
      }
      schedule();
    },
    wait(ms) {
      if (reduced) return Promise.resolve();
      return new Promise((resolve) => {
        if (cancelled) return;
        waiters.push({ at: now() + ms, resolve });
        schedule();
      });
    },
    frames(duration, draw) {
      if (cancelled) return;
      drawers.push({ start: now(), duration, last: -1, draw });
      schedule();
    },
    animate(el, frames, options) {
      const a = el.animate(frames, { fill: "both", ...options, ...(reduced ? { duration: 0, delay: 0, endDelay: 0 } : {}) });
      if (reduced) { a.finish(); return a; }
      animations.add(a);
      a.addEventListener("finish", () => animations.delete(a), { once: true });
      if (!on) a.pause();
      return a;
    },
    cancel() {
      cancelled = true;
      cancelAnimationFrame(frame);
      waiters.length = 0;
      drawers.length = 0;
      for (const a of animations) a.cancel();
      animations.clear();
    },
  };
}

/**
 * A critically-or-under-damped spring in Apple's terms (`duration` is the perceptual response,
 * `bounce` 0..1). Returns progress samples (which overshoot 1 when it bounces) and the time it
 * takes to settle.
 */
export function springSamples(durationMs: number, bounce: number, steps = 48): { offsets: number[]; values: number[]; total: number } {
  const zeta = 1 - Math.max(0, Math.min(0.9, bounce));
  const w0 = (2 * Math.PI) / (durationMs / 1000);
  const value = (t: number) => {
    if (zeta >= 1) return 1 - Math.exp(-w0 * t) * (1 + w0 * t);
    const wd = w0 * Math.sqrt(1 - zeta * zeta);
    return 1 - Math.exp(-zeta * w0 * t) * (Math.cos(wd * t) + ((zeta * w0) / wd) * Math.sin(wd * t));
  };
  // Settle when the envelope is under 0.2% of the distance.
  const settle = Math.min(3, -Math.log(0.002) / (zeta * w0));
  const total = settle * 1000;
  const offsets: number[] = [];
  const values: number[] = [];
  for (let i = 0; i <= steps; i++) {
    const o = i / steps;
    offsets.push(o);
    values.push(i === steps ? 1 : value(o * settle));
  }
  return { offsets, values, total };
}

/** The app's Liquid Glass open (1.25× spring, 252 ms, bounce 0.17) and close (283.5 ms) springs. */
export const GLASS_OPEN = { duration: 252, bounce: 0.17 };
export const GLASS_CLOSE = { duration: 283.5, bounce: 0.1 };
/** `layout={0.26}` resizes (the Stella bubble widening). */
export const LAYOUT = { duration: 260, bounce: 0.08 };

const lerp = (a: number, b: number, p: number) => a + (b - a) * p;

export type Box = { x: number; y: number; w: number; h: number; r: number };

/** Keyframes moving an absolutely placed element between two boxes on a spring. */
export function boxSpring(from: Box, to: Box, spring: { duration: number; bounce: number }): { frames: Keyframe[]; duration: number } {
  const { offsets, values, total } = springSamples(spring.duration, spring.bounce);
  const frames = offsets.map((offset, i) => {
    const p = values[i]!;
    // Size overshoots; corners never go below the smaller box's rounding.
    const w = Math.max(1, lerp(from.w, to.w, p));
    const h = Math.max(1, lerp(from.h, to.h, p));
    const r = Math.min(Math.max(lerp(from.r, to.r, Math.min(1, p)), 0), Math.min(w, h) / 2);
    return {
      offset,
      left: `${lerp(from.x, to.x, p)}px`,
      top: `${lerp(from.y, to.y, p)}px`,
      width: `${w}px`,
      height: `${h}px`,
      borderRadius: `${r}px`,
    };
  });
  return { frames, duration: total };
}

/** Keyframes for one numeric style on a spring (`fmt` turns a value into the CSS string). */
export function valueSpring(prop: string, from: number, to: number, spring: { duration: number; bounce: number }, fmt: (v: number) => string): { frames: Keyframe[]; duration: number } {
  const { offsets, values, total } = springSamples(spring.duration, spring.bounce);
  return { frames: offsets.map((offset, i) => ({ offset, [prop]: fmt(lerp(from, to, values[i]!)) })), duration: total };
}

export const EASE_OUT = "cubic-bezier(0.22, 1, 0.36, 1)";
export const EASE_IN_OUT = "cubic-bezier(0.65, 0, 0.35, 1)";

/**
 * Per-frame drawing on the scene's clock (a waveform, a dither field): `draw` gets the milliseconds
 * since it started, follows the clock (still off screen, the loop's restart ends it) and is drawn
 * once at `heldAt` under reduced motion.
 */
export function ticker(clock: Clock, duration: number, draw: (ms: number) => void, heldAt = 0) {
  if (clock.reduced) {
    draw(heldAt);
    return;
  }
  draw(0);
  clock.frames(duration, draw);
}
