import type { StellaCharacterShape, StellaCharacterState } from "@/ui/stella-character/rig-model";
import { AMBIENT_WINDOW_MS, EYE_INTRO_MS, MarkSim, TIMING, TRANSITION_MS } from "./sim";
import { burstLayer, cappedFps, eyeIntro, eyeLoop, fpsFor, perMotion, steadyLayers, stillLayers, transitionLayers, type EyeSource, type MarkConfig, type MarkScene } from "./scene";

/** A resumed or reshaped loop picks up at the nearest of these steps of its activity's loop so the steady cache stays compact. */
const ACTIVITY_PHASE_MS = 120;
const AMBIENT_PHASE_MS = 2000;
const COMMIT_SLACK_MS = 20;

const mod = (v: number, m: number) => ((v % m) + m) % m;

/**
 * Decides what the engine plays for one mark: a strip of the change while it settles, then
 * steady layers that loop by themselves, or one still drawing while paused. It commits once
 * when the state changes and once when the change has settled; nothing in between.
 */
export class MarkDirector {
  private sim: MarkSim;
  private readonly cfg: MarkConfig;
  private readonly stepMs: number;
  private readonly reduced: boolean;
  private paused: boolean;
  private pausedAt: number | null = null;
  private pausedFor = 0;
  private epoch = 0;
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private settleTimer: ReturnType<typeof setTimeout> | null = null;
  private eyeTimer: ReturnType<typeof setTimeout> | null = null;
  private settleAt = -Infinity;
  private onChange: (() => void) | null = null;
  private steady = false;
  /** The steady scene held before `pause()`, so resuming a covered mark (closing a drawer or
   *  viewer) restores its cached layers and eye loop without rebuilding a throwaway eye intro. */
  private pausedSteady: { state: StellaCharacterState; shape: StellaCharacterShape; scene: MarkScene } | null = null;
  scene: MarkScene = { layers: [], eyes: null, burst: null };

  constructor(cfg: MarkConfig, state: StellaCharacterState, shape: StellaCharacterShape, paused: boolean, reduced: boolean) {
    this.cfg = cfg;
    this.stepMs = 1000 / cappedFps(cfg, fpsFor(cfg.size));
    this.reduced = reduced;
    this.paused = paused;
    if (paused) this.pausedAt = performance.now();
    const t = this.now();
    this.sim = new MarkSim(state, shape, cfg.size, this.stepMs, t);
    if (paused || reduced) this.showStill();
    else if (this.sim.activity) {
      this.sim.enter(t);
      this.showTransition(t);
    } else this.showSteady();
  }

  get state() {
    return this.sim.state;
  }
  get shape() {
    return this.sim.shapeName;
  }

  start(onChange: () => void) {
    this.onChange = onChange;
    if (this.paused || this.reduced) return;
    if (!this.steady && this.settleAt > -Infinity) this.armSettle();
    const eyesIn = this.sim.eyes.loopAt - this.now();
    if (this.steady && eyesIn > 1) this.armEyes(eyesIn);
  }

  dispose() {
    this.onChange = null;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }

  private now() {
    const p = this.pausedAt !== null ? performance.now() - this.pausedAt : 0;
    return performance.now() - this.pausedFor - p;
  }

  private changed() {
    this.onChange?.();
  }

  private later(ms: number, fn: () => void) {
    const id = setTimeout(() => {
      this.timers.delete(id);
      if (this.onChange) fn();
    }, ms);
    this.timers.add(id);
    return id;
  }

  private cancel(id: ReturnType<typeof setTimeout> | null) {
    if (id === null) return;
    clearTimeout(id);
    this.timers.delete(id);
  }

  private showStill() {
    this.steady = false;
    this.cancel(this.settleTimer);
    this.cancel(this.eyeTimer);
    this.settleTimer = this.eyeTimer = null;
    if (this.reduced) {
      const still = new MarkSim(this.sim.state, this.sim.shapeName, this.cfg.size, this.stepMs, 0);
      this.scene = { layers: stillLayers(this.cfg, still, ++this.epoch), eyes: null, burst: null };
      return;
    }
    this.sim.advance(this.now());
    this.scene = { layers: stillLayers(this.cfg, this.sim, ++this.epoch), eyes: null, burst: this.scene.burst };
  }

  private showTransition(t = this.now()) {
    this.steady = false;
    this.cancel(this.eyeTimer);
    this.eyeTimer = null;
    this.sim.advance(t);
    this.settleAt = t + TRANSITION_MS;
    this.sim.eyes = { ...this.sim.eyes, loopAt: this.settleAt };
    this.scene = { layers: transitionLayers(this.cfg, this.sim, ++this.epoch), eyes: null, burst: this.scene.burst };
    this.armSettle();
  }

  private armSettle() {
    this.cancel(this.settleTimer);
    this.settleTimer = this.later(Math.max(0, this.settleAt - this.now()) + COMMIT_SLACK_MS, () => {
      this.settleTimer = null;
      this.showSteady();
      this.changed();
    });
  }

  /** Moves the loops' clocks to the nearest phase the steady layers start from, so their set stays small. */
  private alignClocks(t: number) {
    const s = this.sim;
    if (s.activity) {
      const m = TIMING[s.activity].period;
      const clock = TRANSITION_MS + mod(Math.round((t - s.activityStart - TRANSITION_MS) / ACTIVITY_PHASE_MS) * ACTIVITY_PHASE_MS, m);
      const shift = t - clock - s.activityStart;
      s.activityStart += shift;
      if (s.bounceStart !== null) s.bounceStart += shift;
    } else {
      const clock = TRANSITION_MS + mod(Math.round((t - s.ambientStart - TRANSITION_MS) / AMBIENT_PHASE_MS) * AMBIENT_PHASE_MS, AMBIENT_WINDOW_MS);
      s.ambientStart = t - clock;
    }
  }

  private showSteady() {
    const t = this.now();
    const s = this.sim;
    s.advance(t);
    this.alignClocks(t);
    this.steady = true;
    const a = s.activity;
    const layers = steadyLayers(this.cfg, s.state, s.shapeName, a ? Math.round(t - s.activityStart) : 0, a ? 0 : Math.round(t - s.ambientStart));
    const eyes = t >= s.eyes.loopAt - 1 ? this.loopEyes() : this.introEyes();
    this.scene = { layers, eyes, burst: this.scene.burst };
    if (t < s.eyes.loopAt - 1) this.armEyes(s.eyes.loopAt - t);
  }

  private loopEyes(): EyeSource {
    const s = this.sim;
    const { state, shapeName, activity } = s;
    return perMotion((motion) => eyeLoop(this.cfg, state, shapeName, activity, motion));
  }

  private introEyes(): EyeSource {
    const sim = this.sim.clone();
    const epoch = ++this.epoch;
    return perMotion(() => eyeIntro(this.cfg, sim, epoch));
  }

  private armEyes(ms: number) {
    this.cancel(this.eyeTimer);
    this.eyeTimer = this.later(ms + COMMIT_SLACK_MS, () => {
      this.eyeTimer = null;
      if (!this.steady) return;
      this.sim.eyes = { ...this.sim.eyes, loopAt: Math.min(this.sim.eyes.loopAt, this.now()) };
      this.scene = { ...this.scene, eyes: this.loopEyes() };
      this.changed();
    });
  }

  setState(next: StellaCharacterState) {
    const t = this.now();
    const before = this.sim.activity;
    if (!this.sim.setState(next, t, t + EYE_INTRO_MS)) return;
    if (next === "celebrate") this.burst(18, false);
    if (this.reduced || this.paused) this.showStill();
    else if (this.steady && this.sim.activity === before) {
      this.scene = { ...this.scene, eyes: this.introEyes() };
      this.armEyes(EYE_INTRO_MS);
    } else this.showTransition();
    this.changed();
  }

  setShape(next: StellaCharacterShape) {
    if (!this.sim.setShape(next, this.now())) return;
    if (this.reduced || this.paused) this.showStill();
    else this.showTransition();
    this.changed();
  }

  pause() {
    if (this.paused) return;
    this.paused = true;
    const t = this.now();
    this.pausedAt = performance.now();
    this.sim.advance(t);
    if (this.steady) {
      this.pausedSteady = {
        state: this.sim.state,
        shape: this.sim.shapeName,
        scene: { layers: this.scene.layers, eyes: this.loopEyes(), burst: null },
      };
      this.alignClocks(t);
    } else {
      this.pausedSteady = null;
    }
    if (!this.reduced) this.showStill();
    this.changed();
  }

  resume() {
    if (!this.paused) return;
    this.paused = false;
    if (this.pausedAt !== null) this.pausedFor += performance.now() - this.pausedAt;
    this.pausedAt = null;
    const kept = this.pausedSteady;
    this.pausedSteady = null;
    if (this.reduced) return;
    const t = this.now();
    if (kept && kept.state === this.sim.state && kept.shape === this.sim.shapeName && t >= this.settleAt) {
      this.steady = true;
      this.scene = { ...kept.scene, burst: this.scene.burst };
    } else if (t < this.settleAt) {
      this.showTransition();
    } else {
      this.sim.restartEyes(t, t + EYE_INTRO_MS);
      this.showSteady();
    }
    this.changed();
  }

  sparkle(count = 16) {
    this.burst(count, true);
  }

  private burst(count: number, notify: boolean) {
    if (this.paused || this.reduced) return;
    const { node, ms } = burstLayer(this.cfg, count, ++this.epoch);
    this.scene = { ...this.scene, burst: node };
    this.later(ms + COMMIT_SLACK_MS, () => {
      if (this.scene.burst !== node) return;
      this.scene = { ...this.scene, burst: null };
      this.changed();
    });
    if (notify) this.changed();
  }
}
