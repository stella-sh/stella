import type { VectorPath } from "../../rune";
import { wakeScene } from "../seams";
import { roomFor } from "./measures";
import type { FlowerKind } from "./near";
import { oval, rng } from "./paint";
import type { Garden } from "./palette";
import { drawSpirit, poseKey, type Eyes, type Pose } from "./spirit";

type Handle = { set: (patch: Record<string, unknown>) => void };
type Place = { x?: number; y?: number; rotate?: number; opacity?: number; scale?: number };

const TAU = Math.PI * 2;
const ease = (from: number, to: number, rate: number, dt: number) => from + (to - from) * Math.min(1, rate * dt);
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const inOut = (u: number) => u * u * (3 - 2 * u);
const round = (v: number | undefined, by: number) => (v === undefined ? "" : Math.round(v * by));

/**
 * One element the scene moves: it hears only what changed. The engine eases an upright piece back
 * onto whole pixels each time it stops, a run of frames for every move; a turned piece costs one
 * frame. So whatever drifts here is kept turned.
 */
export class Mover {
  private handle: Handle | null = null;
  private placed = "";
  private drawn = "";
  readonly ref = (handle: Handle | null) => {
    this.handle = handle;
    this.placed = "";
    this.drawn = "";
  };
  to(place: Place) {
    const key = `${round(place.x, 4)}|${round(place.y, 4)}|${round(place.rotate, 500)}|${round(place.opacity, 50)}|${round(place.scale, 100)}`;
    if (key === this.placed || !this.handle) return;
    this.placed = key;
    this.handle.set(place);
  }
  draw(key: string, paths: () => VectorPath[]) {
    if (key === this.drawn || !this.handle) return;
    this.drawn = key;
    this.handle.set({ paths: paths() });
  }
}

/** Whether Stella is at work: the stone lantern burns while she is. */
export const hearth = { working: false };

export type Plot = { w: number; h: number; k: number; night: boolean };

type Tuft = { mover: Mover; x: number; size: number; kind: number; phase: number; push: number; over: boolean; kick: number; kickAt: number };
type Spray = { mover: Mover; x: number; phase: number };
type Flower = { sway: Mover; bud: Mover; bloom: Mover; halo: Mover; x: number; size: number; kind: FlowerKind; phase: number; open: number; want: number; spent: number; turn: number; kick: number; kickAt: number };
type Mote = { mover: Mover; kind: "petal" | "seed" | "firefly"; tone: string; ambient: boolean; x: number; y: number; vx: number; vy: number; turn: number; spin: number; age: number; life: number; size: number; phase: number; homeX: number; homeY: number };
type PipState = "under" | "peek" | "rise" | "idle" | "walk" | "hide" | "startle" | "giggle" | "twirl" | "doze";
type Pip = {
  place: Mover; body: Mover; kind: number; state: PipState; t: number; wait: number; x: number; lo: number; hi: number; goal: number; pace: number;
  sink: number; sinkTo: number; dive: number; pose: Pose; eyes: Eyes; blink: number; near: number; nearFor: number; nudged: boolean; fleeing: boolean;
  out: number; stay: number; wiggle: number; hopAt: number; reactions: number; mind: number;
};

const AMBIENT = 11;
const SPARE = 16;
export const MOTES = AMBIENT + SPARE;
export const PIPS = 3;
/** How far below its standing place a spirit goes to be out of sight. */
const DIVE = 84;

const disc = (r: number) => oval(12, 12, r, r);
const moteShape = (kind: Mote["kind"], tone: string, light: string): VectorPath[] =>
  kind === "petal"
    ? [{ d: "M12 3C17 6 18 14 12 21C6 14 7 6 12 3Z", fill: tone }, { d: "M12 6.5C14 10 13.5 14 12 18", stroke: light, strokeWidth: 0.9, cap: "round", opacity: 0.55 }]
    : kind === "seed"
      ? [{ d: "M12 13L12 20", stroke: tone, strokeWidth: 0.9, cap: "round", opacity: 0.85 }, { d: "M12 13L7 7M12 13L12 5M12 13L17 7M12 13L5 10.5M12 13L19 10.5M12 13L9.3 5.5M12 13L14.7 5.5", stroke: tone, strokeWidth: 0.7, cap: "round" }, { d: oval(12, 20.5, 1, 1.4), fill: "#8a7a55" }]
      : [{ d: disc(10), fill: tone, opacity: 0.1 }, { d: disc(6), fill: tone, opacity: 0.2 }, { d: disc(2.2), fill: "#fffbe0" }];

/** A dragonfly, 48 by 30, heading right (`face` 1) or left, its wings up or down. */
export function drawDragonfly(face: number, up: boolean, body: string, wing: string): VectorPath[] {
  const x = (v: number) => (face > 0 ? v : 48 - v);
  const wingTo = (ax: number, ay: number, bx: number, by: number) => `M${x(30)} 15Q${x(ax)} ${ay} ${x(bx)} ${by}Q${x((ax + bx) / 2 + 3)} ${(ay + by) / 2 + 4} ${x(30)} 15Z`;
  const wings = up ? [wingTo(22, 2, 14, 4), wingTo(36, 0, 42, 3)] : [wingTo(18, 8, 11, 12), wingTo(40, 6, 45, 11), wingTo(22, 24, 15, 25), wingTo(38, 26, 43, 24)];
  return [
    ...wings.map((d) => ({ d, fill: wing, opacity: up ? 0.62 : 0.4 })),
    { d: `M${x(6)} 17L${x(27)} 15.5`, stroke: body, strokeWidth: 1.7, cap: "round" as const },
    { d: `M${x(26)} 15.5L${x(35)} 15`, stroke: body, strokeWidth: 3.6, cap: "round" as const },
    { d: oval(x(38.5), 14.8, 2.3, 2.3), fill: body },
  ];
}

/** Everything in the garden that moves, and what it does when touched. */
export class Scene {
  plot: Plot = { w: 1400, h: 900, k: 1, night: false };
  private garden!: Garden;
  private random = rng(77);
  private clock = 0;
  private calm = 1;
  private atWork = false;
  away = false;
  narrow = false;
  /** No room beside the composer: the spirits look over its top edge instead of standing in front of it. */
  peeking = false;
  ground = 46;

  tufts: Tuft[] = [];
  fringe: Tuft[] = [];
  sprays: Spray[] = [];
  flowers: Flower[] = [];
  motes: Mote[] = [];
  pips: Pip[] = [];
  shadows = [new Mover(), new Mover()];
  dapples = [new Mover(), new Mover()];
  lantern = { lit: new Mover(), halo: new Mover(), on: 0, want: 0, touched: false, x: 0, y: 0 };
  fly = { mover: new Mover(), x: -80, y: -80, fromX: -80, fromY: -80, toX: 300, toY: 200, t: 0, dur: 1.4, rest: 2, face: 1, up: false, gone: 0 };
  private nextSpare = 0;

  private rand = (lo: number, hi: number) => lo + (hi - lo) * this.random();

  /** Lays the garden out for a window and a time of day; what was there keeps its place and mood. */
  plan(plot: Plot, garden: Garden) {
    const turned = this.garden !== garden;
    const { w, h, k } = plot;
    this.plot = plot;
    this.garden = garden;
    const r = rng(5);
    const side = (w - 800) / 2 - 40;
    this.narrow = side < 110;
    const beside = side + 40;
    this.peeking = beside < 84;
    this.ground = this.peeking ? 47 : this.narrow ? 46 : 46 * k;

    const row = (old: Tuft[], step: number, size: (edge: number) => number): Tuft[] =>
      Array.from({ length: Math.ceil(w / step) + 2 }, (_, i) => {
        const x = (i - 0.5) * step + (r() - 0.5) * step * 0.5;
        const kept = old[i];
        return { mover: kept?.mover ?? new Mover(), x, size: size(Math.min(1, Math.abs(x / w - 0.5) * 2)), kind: Math.floor(r() * 6), phase: r() * TAU, push: kept?.push ?? 0, over: false, kick: 0, kickAt: 0 };
      });
    this.tufts = row(this.tufts, 54 * k, (edge) => k * (0.58 + 0.54 * edge ** 1.5 + r() * 0.16));
    this.fringe = row(this.fringe, 44 * k, (edge) => k * (0.34 + 0.1 * edge + r() * 0.1));

    const besideSlips = (w - 800) / 2 >= roomFor(4) ? 300 : 250;
    const hang = this.narrow ? [[0.34, 0], [0.8, 3]] : [[besideSlips * k / w, 0], [420 * k / w, 1], [1 - (330 * k) / w, 3]];
    this.sprays = hang.map(([at], i) => ({ mover: this.sprays[i]?.mover ?? new Mover(), x: at! * w, phase: i * 1.7 }));

    const beds: [number, FlowerKind, boolean, boolean][] = this.narrow
      ? [[0.08, "daisy", true, true], [0.24, "poppy", false, true], [0.8, "bell", false, false], [0.93, "cosmos", true, true]]
      : [[0.052, "daisy", true, true], [0.2, "poppy", false, true], [0.846, "bell", false, false], [0.914, "cosmos", true, true], [0.972, "daisy", false, true]];
    this.flowers = beds.map(([at, kind, day, dusk], i) => {
      const kept = this.flowers[i];
      const open = turned || !kept ? ((plot.night ? dusk : day) ? 1 : 0) : kept.want;
      return {
        sway: kept?.sway ?? new Mover(), bud: kept?.bud ?? new Mover(), bloom: kept?.bloom ?? new Mover(), halo: kept?.halo ?? new Mover(),
        x: at * w, size: k * (1.08 + r() * 0.24), kind, phase: r() * TAU, open: turned || !kept ? open : kept.open, want: open, spent: 0, turn: this.clock + this.rand(50, 120), kick: 0, kickAt: 0,
      };
    });

    this.lantern.x = 64 * k + 65 * 1.3 * k;
    this.lantern.y = h - 86 * k - (190 - 80) * 1.3 * k;
    if (turned || !this.lantern.touched) {
      this.lantern.want = plot.night ? 1 : 0;
      if (turned) this.lantern.on = this.lantern.want;
    }

    this.motes = Array.from({ length: MOTES }, (_, i) => {
      const mover = this.motes[i]?.mover ?? new Mover();
      const mote: Mote = { mover, kind: "petal", tone: "", ambient: i < AMBIENT, x: -60, y: -60, vx: 0, vy: 0, turn: 0, spin: 0, age: 0, life: 0, size: 1, phase: r() * TAU, homeX: 0, homeY: 0 };
      if (mote.ambient) this.settle(mote, i, true);
      return mote;
    });

    const [lo, hi] = this.peeking ? [0.14 * w, 0.86 * w] : this.narrow ? [30, beside - 30] : [30, Math.min(0.2 * w, side)];
    this.pips = Array.from({ length: PIPS }, (_, i) => {
      const kept = this.pips[i];
      const right = !this.peeking && i === 1;
      const zone: [number, number] = this.peeking ? [lo + ((hi - lo) / 3) * i, lo + ((hi - lo) / 3) * (i + 1)] : right ? [w - hi, w - lo] : i === 0 ? [lo, hi] : [w - hi, w - lo - 60 * k];
      const fresh: Pip = {
        place: new Mover(), body: new Mover(), kind: i, state: "under", t: 0, wait: 2.5 + i * 4.2, x: this.rand(zone[0], zone[1]), lo: zone[0], hi: zone[1], goal: 0, pace: 46,
        sink: 1, sinkTo: 1, dive: 4, pose: { squash: 0, look: 0, eyes: "open", step: 0, sprout: 0, glow: 0 }, eyes: "open", blink: 0, near: 0, nearFor: 0, nudged: false, fleeing: false,
        out: 0, stay: this.rand(26, 48), wiggle: 0, hopAt: -9, reactions: i, mind: 0,
      };
      return kept ? { ...kept, lo: zone[0], hi: zone[1], x: clamp(kept.x, zone[0], zone[1]) } : fresh;
    });
    return this;
  }

  private settle(mote: Mote, i: number, anywhere: boolean) {
    const { w, h, night } = this.plot;
    mote.age = this.rand(0, 20);
    mote.life = 0;
    mote.size = this.rand(0.55, 1);
    if (night) {
      mote.kind = "firefly";
      mote.tone = this.garden.firefly;
      mote.turn = this.rand(0.4, TAU - 0.4);
      const edge = this.random() < 0.7;
      mote.homeX = edge ? (this.random() < 0.5 ? this.rand(0.04, 0.3) : this.rand(0.7, 0.96)) * w : this.rand(0.3, 0.7) * w;
      mote.homeY = this.rand(0.45, 0.9) * h;
      return;
    }
    mote.kind = i % 4 === 3 ? "seed" : "petal";
    mote.tone = mote.kind === "seed" ? this.garden.seedFluff : this.garden.petals[i % this.garden.petals.length]!;
    mote.spin = this.rand(-1.3, 1.3);
    mote.turn = this.rand(0, TAU);
    if (anywhere) {
      mote.x = this.rand(0, w);
      mote.y = this.rand(-0.1, 1) * h;
    } else if (!this.away && this.random() < 0.6) {
      mote.x = this.rand(0.3, 1.15) * w;
      mote.y = -24;
    } else {
      mote.x = w + 24;
      mote.y = this.rand(this.away ? 0.5 : 0, this.away ? 0.82 : 0.7) * h;
    }
  }

  /** Sends `count` petals, seeds or sparks out from a point. */
  burst(x: number, y: number, kind: Mote["kind"], tone: string, count: number, lift = 0) {
    for (let i = 0; i < count; i++) {
      const mote = this.motes[AMBIENT + (this.nextSpare++ % SPARE)];
      if (!mote) return;
      const angle = this.rand(0, TAU);
      const speed = this.rand(26, 78);
      Object.assign(mote, { kind, tone, x: x + Math.cos(angle) * 4, y: y + Math.sin(angle) * 4, vx: Math.cos(angle) * speed, vy: Math.sin(angle) * speed * 0.8 - lift, turn: angle, spin: this.rand(-3, 3), age: 0, life: this.rand(2.6, 4.4), size: this.rand(0.55, 0.95) });
    }
  }

  private gust(x: number) {
    const u = this.clock * 0.2 - x * 0.0012;
    return 0.5 + 0.5 * Math.sin(u * TAU) * (0.62 + 0.38 * Math.sin(u * 2.3 + 1.1));
  }

  private breeze(x: number, phase: number) {
    const gust = this.gust(x);
    return this.calm * ((0.016 + 0.062 * gust) * Math.sin(this.clock * 1.9 + x * 0.011 + phase) + 0.04 * gust);
  }

  tap(x: number, y: number) {
    wakeScene();
    this.burst(x, y, this.plot.night ? "firefly" : "seed", this.plot.night ? this.garden.firefly : this.garden.seedFluff, 7, 18);
    for (const pip of this.pips) {
      if (Math.abs(pip.x - x) > 280 || (pip.state !== "idle" && pip.state !== "peek")) continue;
      pip.pose.look = Math.sign(x - pip.x);
      pip.eyes = "wide";
      pip.mind = 0.8;
      pip.hopAt = this.clock;
    }
    if (Math.hypot(this.fly.x - x, this.fly.y - y) < 130) this.scareFly();
  }

  overTuft(i: number, inside: boolean) {
    wakeScene();
    const tuft = this.tufts[i];
    if (tuft) tuft.over = inside;
  }

  pressTuft(i: number) {
    wakeScene();
    const tuft = this.tufts[i];
    if (!tuft) return;
    tuft.kick = 0.16;
    tuft.kickAt = this.clock;
    this.burst(tuft.x, this.plot.h - 96 * tuft.size, "seed", this.garden.seedFluff, 4, 30);
  }

  pressFlower(i: number) {
    wakeScene();
    const flower = this.flowers[i];
    if (!flower) return;
    const tone = this.garden.near.petals[flower.kind];
    const y = this.plot.h + 8 - 96 * flower.size;
    flower.kick = 0.11;
    flower.kickAt = this.clock;
    flower.turn = this.clock + this.rand(70, 130);
    if (flower.want === 0) {
      flower.want = 1;
      flower.spent = 0;
      this.burst(flower.x, y, "petal", tone, 5, 26);
      return;
    }
    this.burst(flower.x, y, "petal", tone, 8, 34);
    if (++flower.spent >= 3) flower.want = 0;
  }

  pressLantern() {
    wakeScene();
    this.lantern.touched = true;
    this.lantern.want = this.lantern.want ? 0 : 1;
    if (this.lantern.want) this.burst(this.lantern.x, this.lantern.y, "firefly", this.garden.lamplight, 5, 22);
  }

  private scareFly() {
    const fly = this.fly;
    Object.assign(fly, { fromX: fly.x, fromY: fly.y, toX: fly.x < this.plot.w / 2 ? -90 : this.plot.w + 90, toY: -60, t: 0, dur: 0.75, gone: this.rand(7, 12) });
    fly.face = fly.toX > fly.x ? 1 : -1;
  }

  pressFly() {
    wakeScene();
    this.scareFly();
  }

  nearPip(i: number, side: number) {
    wakeScene();
    const pip = this.pips[i];
    if (!pip) return;
    if (side === 0 && pip.near === 0) return;
    pip.near = side;
    if (side === 0) pip.nudged = false;
  }

  pressPip(i: number) {
    wakeScene();
    const pip = this.pips[i];
    if (!pip) return;
    if (pip.sink > 0.5 || pip.state === "hide" || pip.state === "under") {
      this.enter(pip, "hide");
      pip.dive = 10;
      pip.wait = this.rand(2, 3.4);
      return;
    }
    const top = this.plot.h - this.ground - 44;
    const react = pip.reactions++ % 3;
    if (react === 0) {
      this.enter(pip, "startle");
    } else if (react === 1) {
      this.enter(pip, "giggle");
      this.burst(pip.x, top, "petal", this.garden.petals[0]!, 4, 40);
    } else {
      this.enter(pip, "twirl");
      this.burst(pip.x, top, this.plot.night ? "firefly" : "seed", this.plot.night ? this.garden.firefly : this.garden.seedFluff, 6, 36);
    }
  }

  private enter(pip: Pip, state: PipState) {
    pip.state = state;
    pip.t = 0;
    pip.dive = 4;
    if (state === "under") pip.wait = pip.fleeing ? this.rand(1.6, 2.6) : this.rand(9, 24);
    if (state === "peek") {
      pip.wait = this.rand(2.4, 4);
      pip.out = 0;
      pip.stay = this.rand(26, 48);
      pip.fleeing = false;
    }
    if (state === "idle") pip.wait = this.rand(1.4, 3.8);
  }

  private walk(pip: Pip, goal: number, pace = 46) {
    pip.goal = clamp(goal, pip.lo, pip.hi);
    pip.pace = pace;
    this.enter(pip, "walk");
  }

  private stepPip(pip: Pip, dt: number) {
    const pose = pip.pose;
    pip.t += dt;
    let hop = 0;
    let turn = 0;
    pose.glow = ease(pose.glow, 0, 1.4, dt);
    pose.squash = ease(pose.squash, 0, 8, dt);
    pose.step = 0;
    pip.wiggle = ease(pip.wiggle, 0, 2.2, dt);
    pip.mind = Math.max(0, pip.mind - dt);
    if (pip.mind === 0 && pip.eyes === "wide" && pip.state === "idle") pip.eyes = "open";
    pip.blink -= dt;
    if (pip.blink < -0.2 && this.random() < dt * 0.3) pip.blink = 0.13;
    pip.nearFor = pip.near ? pip.nearFor + dt : 0;
    const since = this.clock - pip.hopAt;
    if (since < 0.34) hop += Math.sin((since / 0.34) * Math.PI) * 9;

    switch (pip.state) {
      case "under":
        pip.sinkTo = 1;
        if (pip.t > pip.wait && !this.away) this.enter(pip, "peek");
        break;
      case "peek":
        pip.sinkTo = pip.near ? 0.56 : 0.2;
        pip.eyes = pip.t < 0.7 || pip.near ? "wide" : "open";
        pose.look = pip.near || (Math.sin(pip.t * 2.2) > 0 ? 1 : -1);
        if (pip.t > pip.wait && !pip.near) this.enter(pip, "rise");
        break;
      case "rise":
        pip.sinkTo = 0;
        hop += Math.sin(Math.min(1, pip.t / 0.42) * Math.PI) * 11;
        if (pip.t > 0.42) {
          pose.squash = 0.15;
          pip.eyes = "open";
          this.enter(pip, "idle");
        }
        break;
      case "idle":
        pip.out += dt;
        if (this.away) {
          this.enter(pip, "doze");
        } else if (pip.near) {
          pose.look = pip.near;
          turn = pip.near * 0.07;
          if (pip.nearFor > 1.1 && !pip.nudged) {
            pip.nudged = true;
            this.walk(pip, pip.x + pip.near * 30);
          }
        } else if (pip.t > pip.wait) {
          const whim = this.random();
          if (pip.out > pip.stay) this.enter(pip, "hide");
          else if (whim < 0.3) this.walk(pip, this.rand(pip.lo, pip.hi));
          else {
            if (whim < 0.55) pose.look = [-1, 0, 1][Math.floor(this.random() * 3)]!;
            else if (whim < 0.78) pip.wiggle = 1;
            else pip.hopAt = this.clock;
            this.enter(pip, "idle");
          }
        }
        pose.sprout = pip.wiggle * Math.sin(pip.t * 13);
        break;
      case "walk": {
        const way = Math.sign(pip.goal - pip.x) || 1;
        const beat = pip.pace > 100 ? 0.2 : 0.36;
        const phase = pip.t / beat;
        hop += Math.abs(Math.sin(phase * Math.PI)) * (pip.pace > 100 ? 12 : 8);
        pose.step = Math.floor(phase) % 2 ? 1 : 2;
        pose.look = way;
        turn = way * 0.06;
        pip.x += way * pip.pace * dt;
        pip.out += dt;
        if ((pip.goal - pip.x) * way <= 0) {
          pip.x = pip.goal;
          pose.squash = 0.12;
          if (pip.fleeing) {
            this.enter(pip, "hide");
            pip.dive = 9;
          } else this.enter(pip, "idle");
        }
        break;
      }
      case "hide":
        pip.sinkTo = 1;
        if (pip.sink > 0.96) {
          const soon = pip.dive > 9.5 ? pip.wait : 0;
          this.enter(pip, "under");
          if (soon) pip.wait = soon;
        }
        break;
      case "startle":
        pip.eyes = "wide";
        pose.squash = -0.16;
        hop += Math.sin(Math.min(1, pip.t / 0.4) * Math.PI) * 24;
        if (pip.t > 0.4) {
          pip.fleeing = true;
          this.walk(pip, pip.x - pip.lo > pip.hi - pip.x ? pip.lo : pip.hi, 150);
        }
        break;
      case "giggle": {
        const fade = 1 - pip.t / 1.4;
        pip.eyes = "glad";
        pose.glow = 1;
        turn = Math.sin(pip.t * 21) * 0.1 * fade;
        pose.squash = 0.05 + Math.sin(pip.t * 21) * 0.05 * fade;
        if (pip.t > 1.4) {
          pip.eyes = "open";
          this.enter(pip, "idle");
        }
        break;
      }
      case "twirl": {
        const u = Math.min(1, pip.t / 0.95);
        pip.eyes = "glad";
        hop += Math.sin(u * Math.PI) * 20;
        turn = inOut(u) * TAU;
        if (u >= 1) {
          pose.squash = 0.16;
          pip.eyes = "open";
          this.enter(pip, "idle");
        }
        break;
      }
      case "doze":
        pip.eyes = "shut";
        pose.squash = 0.03 + 0.025 * Math.sin(this.clock * 1.3 + pip.kind);
        pose.look = 0;
        if (!this.away) {
          pip.eyes = "wide";
          pip.mind = 0.9;
          pip.hopAt = this.clock;
          this.enter(pip, "idle");
        }
        break;
    }

    pip.sink = ease(pip.sink, pip.sinkTo, pip.dive, dt);
    pose.eyes = pip.blink > 0 && pip.eyes === "open" ? "shut" : pip.eyes;
    const size = clamp(this.plot.k, 0.82, 1.08) * 1.3;
    pip.place.to({ x: pip.x - 95, y: -this.ground + pip.sink * DIVE });
    pip.body.to({ y: -hop * size, rotate: turn });
    const coat = this.garden.spirit;
    pip.body.draw(`${this.plot.night}|${poseKey(pose)}`, () => drawSpirit(pip.kind, { body: coat.body, shade: coat.shade, cap: coat.cap[pip.kind % 3]!, capLight: coat.capLight[pip.kind % 3]!, eye: coat.eye, blush: coat.blush }, pose));
  }

  private stepFly(dt: number) {
    const fly = this.fly;
    const { w, h, night } = this.plot;
    if (night) {
      fly.mover.to({ x: -90, y: -90, opacity: 0 });
      return;
    }
    fly.t += dt;
    if (fly.t < fly.dur) {
      const u = inOut(fly.t / fly.dur);
      fly.x = fly.fromX + (fly.toX - fly.fromX) * u;
      fly.y = fly.fromY + (fly.toY - fly.fromY) * u - Math.sin(u * Math.PI) * 16;
    } else {
      fly.x = fly.toX + Math.sin(this.clock * 3.1) * 2.4;
      fly.y = fly.toY + Math.sin(this.clock * 4.3) * 1.8;
      const waiting = fly.gone > 0 ? (fly.gone -= dt) > 0 : (fly.rest -= dt) > 0;
      if (!waiting && !this.away) {
        const edge = this.random() < 0.5 ? this.rand(0.05, 0.24) : this.rand(0.76, 0.95);
        Object.assign(fly, { fromX: fly.x, fromY: fly.y, toX: edge * w, toY: this.rand(0.3, 0.8) * h, t: 0, dur: this.rand(0.9, 1.6), rest: this.rand(2.5, 7), gone: 0 });
        fly.face = fly.toX > fly.x ? 1 : -1;
      }
    }
    fly.up = !fly.up;
    const dip = 0.07 + (fly.t < fly.dur ? 0.16 * Math.sin((fly.t / fly.dur) * Math.PI) : 0.025 * Math.sin(this.clock * 2.3));
    fly.mover.to({ x: fly.x - 24, y: fly.y - 15, rotate: fly.face * dip, opacity: 1 });
    fly.mover.draw(`${fly.face}|${fly.up}`, () => drawDragonfly(fly.face, fly.up, this.garden.dragonfly.body, this.garden.dragonfly.wing));
  }

  private stepMote(mote: Mote, i: number, dt: number) {
    const { h } = this.plot;
    const pace = 0.25 + 0.75 * this.calm;
    mote.age += dt;
    let opacity = 1;
    if (!mote.ambient) {
      if (mote.age >= mote.life) {
        mote.mover.to({ x: -60, y: -60, opacity: 0 });
        return;
      }
      const gust = this.gust(mote.x);
      const slow = Math.exp(-1.6 * dt);
      mote.vx = mote.vx * slow - (mote.kind === "firefly" ? 0 : (10 + 26 * gust) * dt);
      mote.vy = mote.vy * slow + (mote.kind === "petal" ? 30 : mote.kind === "seed" ? -9 : -14) * dt;
      mote.x += mote.vx * dt;
      mote.y += mote.vy * dt;
      mote.turn += mote.spin * dt;
      opacity = clamp((mote.life - mote.age) / (mote.life * 0.4), 0, 1);
    } else if (mote.kind === "firefly") {
      const lamp = this.lantern;
      const [hx, hy] = i < 3 && lamp.on > 0.5 ? [lamp.x + (i - 1) * 46, lamp.y - 10 + i * 14] : [mote.homeX, mote.homeY];
      const a = mote.age * pace;
      const [tx, ty] = [hx + Math.sin(a * 0.31 + mote.phase) * 64 + Math.sin(a * 0.83 + mote.phase * 2) * 18, hy + Math.cos(a * 0.27 + mote.phase) * 36 + Math.sin(a * 0.71 + mote.phase) * 12];
      mote.x = mote.x < -40 ? tx : ease(mote.x, tx, 1.5, dt);
      mote.y = mote.y < -40 ? ty : ease(mote.y, ty, 1.5, dt);
      opacity = 0.12 + 0.88 * Math.max(0, Math.sin(a * 0.9 + mote.phase * 3)) ** 2;
    } else {
      const gust = this.gust(mote.x);
      const flutter = Math.sin(mote.phase + mote.age * 1.7);
      if (mote.kind === "petal") {
        mote.x += (-(16 + 44 * gust) + flutter * 14) * pace * dt;
        mote.y += (15 + mote.size * 8 + Math.cos(mote.phase + mote.age * 1.3) * 8) * pace * dt;
        mote.turn += mote.spin * pace * dt;
      } else {
        mote.x -= (12 + 34 * gust) * pace * dt;
        mote.y += (flutter * 7 - 1.5) * pace * dt;
        mote.turn = 0.25 + flutter * 0.2;
      }
      if (mote.y > h + 26 || mote.x < -30 || mote.y < -40) this.settle(mote, i, false);
    }
    mote.mover.to({ x: mote.x - 12, y: mote.y - 12, rotate: mote.turn, opacity, scale: mote.kind === "firefly" ? mote.size * 1.2 : mote.size });
    mote.mover.draw(`${mote.kind}|${mote.tone}`, () => moteShape(mote.kind, mote.tone, this.garden.near.rim));
  }

  /** Moves the garden on by `dt` seconds. */
  step(dt: number) {
    const { w, night } = this.plot;
    this.clock += dt;
    this.calm = ease(this.calm, this.away ? 0.16 : 1, 0.7, dt);

    const sway = (row: Tuft[], hover: boolean) => {
      for (let i = 0; i < row.length; i++) {
        const tuft = row[i]!;
        let angle = this.breeze(tuft.x, tuft.phase);
        if (hover) {
          const want = (row[i - 1]?.over ? 0.24 : 0) - (row[i + 1]?.over ? 0.24 : 0) + (tuft.over ? (i % 2 ? 0.2 : -0.2) : 0);
          tuft.push = ease(tuft.push, want, want ? 7 : 2.2, dt);
          tuft.kick *= Math.exp(-3.2 * dt);
          angle += tuft.push + (tuft.kick > 0.003 ? tuft.kick * Math.sin((this.clock - tuft.kickAt) * 17) : 0);
        }
        tuft.mover.to({ rotate: angle });
      }
    };
    sway(this.tufts, true);
    sway(this.fringe, false);
    const stir = clamp((this.calm - 0.2) / 0.8, 0, 1);
    for (const spray of this.sprays) spray.mover.to({ rotate: this.breeze(spray.x, spray.phase) * 0.8 * stir });

    for (const flower of this.flowers) {
      if (!this.away && this.clock > flower.turn) {
        flower.want = flower.want ? 0 : 1;
        flower.spent = 0;
        flower.turn = this.clock + this.rand(60, 130);
      }
      flower.open = ease(flower.open, flower.want, 1.6, dt);
      flower.kick *= Math.exp(-3 * dt);
      const open = inOut(clamp(flower.open, 0, 1));
      flower.sway.to({ rotate: this.breeze(flower.x, flower.phase) * 0.75 + (flower.kick > 0.003 ? flower.kick * Math.sin((this.clock - flower.kickAt) * 15) : 0) });
      flower.bud.to({ opacity: 1 - open });
      flower.bloom.to({ opacity: open });
      flower.halo.to({ opacity: night ? open * (0.6 + 0.25 * Math.sin(this.clock * 1.2 + flower.phase)) : 0 });
    }

    const lamp = this.lantern;
    if (hearth.working && !this.atWork) this.burst(lamp.x, lamp.y, "firefly", this.garden.lamplight, 4, 20);
    this.atWork = hearth.working;
    lamp.on = ease(lamp.on, hearth.working ? 1 : lamp.want, 2.4, dt);
    lamp.lit.to({ opacity: inOut(clamp(lamp.on, 0, 1)) });
    lamp.halo.to({ opacity: lamp.on * (night ? 0.9 : 0.5) * (0.86 + 0.08 * Math.sin(this.clock * 7.3) + 0.06 * Math.sin(this.clock * 12.7)) });

    for (let i = 0; i < this.shadows.length; i++) {
      const span = w + 700;
      this.shadows[i]!.to({ x: ((this.clock * (9 + i * 4) + i * span * 0.55) % span) - 600 });
    }
    for (let i = 0; i < this.dapples.length; i++) this.dapples[i]!.to({ opacity: night ? 0 : 0.5 + 0.4 * Math.sin(this.clock * (0.8 + i * 0.37) + i * 2.4) * Math.min(1, this.calm + 0.2) });

    for (let i = 0; i < this.motes.length; i++) this.stepMote(this.motes[i]!, i, dt);
    for (const pip of this.pips) this.stepPip(pip, dt);
    this.stepFly(dt);
  }
}
