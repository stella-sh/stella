import { createRef, useEffect, useMemo, useState, type RefObject } from "react";
import type { HostElement } from "../../../../host/reconciler";
import { useViewport } from "../../../kit/viewport";
import { useTokens } from "../../../theme/ThemeProvider";
import { useSceneLive, useSceneTick, wakeScene } from "../../seams";
import { css, type Lch } from "./color";
import { hand } from "./hand";
import { artOf, blockArt, blockMarks, cell, crumbs, get, HALF, hexOf, LEFT, makeCanvas, makePalette, Mat, paintModel, put, PX, RIGHT, RISE, sizeOf, spot, TOP, trace, where, type Art, type Canvas, type Palette } from "./iso";
import { makeCloud, makeIsland, makeIslet, type Land } from "./land";
import { makeCast, type Cast } from "./sprites";

const FULL = { left: 0, top: 0, right: 0, bottom: 0 };
const ORIGIN = { left: 0, top: 0 };
const BITS = 36;
const CLOUDS = 4;
const PUFFS = 4;
const STREAKS = 6;
const GLINTS = 3;
const FLIES = 5;
const TWINKLES = 5;
const CRITTERS = 3;
const BANDS = 5;
export const PHASES = 4;

/** The sky from its top band to its lowest, for each hour the sun or moon can be nudged to. */
const SKIES: Record<"day" | "night", [Lch, Lch][]> = {
  day: [
    [[0.8, 0.075, 236], [0.94, 0.045, 82]],
    [[0.76, 0.095, 240], [0.91, 0.045, 222]],
    [[0.71, 0.11, 246], [0.9, 0.05, 212]],
    [[0.66, 0.1, 268], [0.87, 0.09, 62]],
  ],
  night: [
    [[0.25, 0.07, 282], [0.44, 0.09, 328]],
    [[0.17, 0.05, 272], [0.29, 0.07, 262]],
    [[0.15, 0.04, 262], [0.3, 0.06, 244]],
    [[0.2, 0.06, 268], [0.48, 0.07, 44]],
  ],
};
const ORBIT: [number, number][] = [
  [-300, 196],
  [-170, 120],
  [40, 96],
  [230, 150],
];

const band = ([top, low]: [Lch, Lch], at: number): Lch => {
  const turn = ((low[2] - top[2] + 540) % 360) - 180;
  return [top[0] + (low[0] - top[0]) * at, top[1] + (low[1] - top[1]) * at, (top[2] + turn * at + 360) % 360];
};
const skyBands = (dark: boolean, phase: number) => Array.from({ length: BANDS }, (_, i) => css(band(SKIES[dark ? "night" : "day"][phase]!, i / (BANDS - 1))));

const refs = (n: number) => Array.from({ length: n }, () => createRef<HostElement>());
const rnd = (n: number) => Math.floor(Math.random() * n);
const snap = (v: number) => Math.round(v / PX) * PX;

type Painted = { canvas: Canvas; art: Art };
type Geo = { W: number; H: number; ix: number; iy: number; cx: number; cy: number };
type Env = { geo: Geo; land: Land; island: Painted; pal: Palette; cast: Cast; dark: boolean; items: Map<number, Art>; repaint: () => void; nudge: () => void };
type Bit = { on: boolean; x: number; y: number; vx: number; vy: number; g: number; life: number; sway: number };
type Fx = { frames: number; f: number; step: (f: number) => void; end?: () => void };
type Critter = { i: number; j: number; k: number; x: number; y: number; wait: number; hop: number; fx: number; fy: number };

const MARKS = blockMarks();
const SOFT = new Set<number>([Mat.leaf, Mat.pine, Mat.blossom, Mat.trunk]);
const FIXED = new Set<number>([Mat.window, Mat.door, Mat.lamp, Mat.water]);

/** Everything in the world that moves or answers a click, kept outside React: it writes to elements directly. */
class Life {
  env!: Env;
  bits = refs(BITS);
  clouds = refs(CLOUDS);
  puffs = refs(PUFFS);
  streaks = refs(STREAKS);
  glints = refs(GLINTS);
  flies = refs(FLIES);
  twinkles = refs(TWINKLES);
  critters = refs(CRITTERS);
  flag = refs(2);
  islets = refs(3);
  orb = createRef<HostElement>();
  mark = createRef<HostElement>();
  crack = createRef<HostElement>();
  item = createRef<HostElement>();
  extra = createRef<HostElement>();
  bird = createRef<HostElement>();

  private bitState: Bit[] = Array.from({ length: BITS }, () => ({ on: false, x: 0, y: 0, vx: 0, vy: 0, g: 0, life: 0, sway: 0 }));
  private fx: Fx[] = [];
  private timer: ReturnType<typeof setInterval> | undefined;
  private beat = 0;
  private cloudAt = Array.from({ length: CLOUDS }, () => ({ x: 0, y: 0, w: 0 }));
  private puffAge = Array.from({ length: PUFFS }, (_, i) => -i * 2);
  private streakAt = Array.from({ length: STREAKS }, (_, i) => i * 13);
  private flyAt = Array.from({ length: FLIES }, () => ({ x: 0, y: 0 }));
  private herd: Critter[] = [];
  private walk: number[] = [];
  private birdRun: { x: number; y: number; dir: number } | null = null;
  private birdIn = 24;
  private busy = false;

  at(i: number, j: number, k: number): [number, number] {
    const { geo, land } = this.env;
    const [sx, sy] = spot(land.model, i, j, k);
    return [geo.ix + (sx + HALF) * PX, geo.iy + (sy + HALF / 2) * PX];
  }

  /** Places everything for a new world: a resize, the other mode, or the first frame. */
  arrange() {
    const { geo, land } = this.env;
    const g = land.model;
    this.cloudAt.forEach((c, i) => {
      c.w = 200;
      c.x = snap(((i * 0.29 + 0.08) % 1) * geo.W);
      c.y = snap([0.1, 0.24, 0.36, 0.6][i]! * geo.H);
      this.clouds[i]!.current?.set({ x: c.x, y: c.y, opacity: 1 });
    });
    this.walk = [];
    for (let j = 0; j < g.m; j++) {
      for (let i = 0; i < g.n; i++) {
        for (let k = g.z - 2; k > 0; k--) {
          const mat = get(g, i, j, k);
          if (!mat) continue;
          const open = (mat === Mat.grass || mat === Mat.path || mat === Mat.sand) && ![[0, 0], [1, 0], [0, 1], [1, 1], [2, 1], [1, 2], [2, 2]].some(([a, b]) => get(g, i + a!, j + b!, k + 1) || get(g, i + a!, j + b!, k + 2));
          if (open) this.walk.push(cell(g, i, j, k));
          break;
        }
      }
    }
    if (this.herd.length === 0 || this.herd.some((c) => !this.walk.includes(cell(g, c.i, c.j, c.k)))) {
      this.herd = Array.from({ length: CRITTERS }, (_, n) => {
        const [i, j, k] = where(g, this.walk[Math.floor(((n + 0.5) / CRITTERS) * this.walk.length)] ?? 0);
        return { i, j, k, x: 0, y: 0, wait: 4 + n * 5, hop: 0, fx: 0, fy: 0 };
      });
    }
    this.herd.forEach((c, n) => this.seat(c, n));
    this.flyAt.forEach((f, i) => {
      f.x = geo.cx - 150 + rnd(300);
      f.y = geo.cy - 90 + rnd(120);
      this.flies[i]!.current?.set({ x: snap(f.x), y: snap(f.y), opacity: this.env.dark ? 1 : 0 });
    });
    const [fx, fy] = this.at(...land.flag);
    this.flag.forEach((ref, f) => ref.current?.set({ x: fx - 2, y: fy - 30 + f * 2, opacity: f ? 0 : 1 }));
    this.extra.current?.set({ x: fx - 4, y: fy - 32 });
    this.placeOrb(false);
    this.streak();
  }

  dispose() {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  private seat(c: Critter, n: number, lift = 0) {
    const [x, y] = this.at(c.i, c.j, c.k);
    c.x = x - 10;
    c.y = y - 20;
    this.critters[n]!.current?.set({ x: c.x, y: c.y - lift, opacity: 1 });
  }

  placeOrb(bounce: boolean, phase = this.phase) {
    const { geo } = this.env;
    const [dx, y] = ORBIT[phase]!;
    this.orb.current?.set({ x: snap(Math.max(60, Math.min(geo.W - 110, geo.cx + dx))), y: snap(y * Math.min(1, geo.H / 940)), scale: bounce ? 0.8 : 1 });
    if (bounce) this.play(2, () => {}, () => this.orb.current?.set({ scale: 1 }));
  }
  phase = 1;

  private streak() {
    const { land } = this.env;
    const drop = land.fall.drop * RISE * PX;
    this.streakAt.forEach((offset, i) => {
      const [x, y] = this.at(...land.fall.at[i % land.fall.at.length]!);
      this.streaks[i]!.current?.set({ x: x - 14 + ((i * 5) % 12), y: y + 6 + (((i % 2) * 4 + offset) % (drop - 16)), opacity: 1 });
    });
  }

  tick() {
    const n = ++this.beat;
    const { geo, land, dark, cast } = this.env;
    this.streakAt = this.streakAt.map((o) => o + 8);
    this.streak();
    if (n % 3 === 0) this.glints.forEach((ref, i) => ref.current?.set({ opacity: (n / 3 + i) % 3 === 0 ? 1 : 0 }));
    if (n % 2 === 0) {
      const f = (n / 2) % 2;
      this.flag.forEach((ref, i) => ref.current?.set({ opacity: i === f ? 1 : 0 }));
      const [sx, sy] = this.at(...land.chimney);
      this.puffAge = this.puffAge.map((age) => (age >= 7 ? 0 : age + 1));
      this.puffs.forEach((ref, i) => {
        const age = this.puffAge[i]!;
        if (age < 0) return;
        const size = [4, 6, 6, 8, 8, 10, 10, 10][age]!;
        ref.current?.set({ x: sx - size / 2 + [0, 2, 2, 4, 6, 6, 8, 10][age]!, y: sy - 8 - age * 6, w: size, h: size, opacity: [0.95, 0.9, 0.8, 0.7, 0.55, 0.4, 0.25, 0][age]! });
      });
      const c = (n / 2) % CLOUDS;
      const cloud = this.cloudAt[c]!;
      cloud.x += PX;
      if (cloud.x > geo.W) cloud.x = -cloud.w;
      this.clouds[c]!.current?.set({ x: cloud.x });
    }
    if (dark) {
      if (n % 2 === 0) {
        const i = (n / 2) % FLIES;
        const f = this.flyAt[i]!;
        f.x = Math.max(geo.cx - 220, Math.min(geo.cx + 220, f.x + (rnd(5) - 2) * PX));
        f.y = Math.max(geo.cy - 150, Math.min(geo.cy + 40, f.y + (rnd(5) - 2) * PX));
        this.flies[i]!.current?.set({ x: snap(f.x), y: snap(f.y), opacity: rnd(4) ? 1 : 0.2 });
      }
      if (n % 3 === 0) this.twinkles.forEach((ref, i) => ref.current?.set({ opacity: (n / 3 + i * 2) % 5 < 2 ? 1 : 0.15 }));
    }
    this.herd.forEach((c, i) => {
      if (c.hop > 0) {
        c.hop = 0;
        this.seat(c, i);
        return;
      }
      if (--c.wait > 0) return;
      c.wait = 5 + rnd(14);
      const g = land.model;
      const options = [[1, 0], [-1, 0], [0, 1], [0, -1]].map(([a, b]) => [c.i + a!, c.j + b!] as const).filter(([a, b]) => [c.k - 1, c.k, c.k + 1].some((k) => this.walk.includes(cell(g, a, b, k))) && !this.herd.some((o) => o !== c && o.i === a && o.j === b));
      const pick = options[rnd(options.length)];
      if (!pick) return;
      const from = [c.x, c.y] as const;
      c.k = [c.k + 1, c.k, c.k - 1].find((k) => this.walk.includes(cell(g, pick[0], pick[1], k))) ?? c.k;
      c.i = pick[0];
      c.j = pick[1];
      const [x, y] = this.at(c.i, c.j, c.k);
      c.hop = 1;
      this.critters[i]!.current?.set({ x: snap((from[0] + x - 10) / 2), y: snap((from[1] + y - 20) / 2 - 10) });
    });
    if (this.birdRun) {
      const b = this.birdRun;
      b.x += b.dir * 12;
      const frame = cast.bird[b.dir > 0 ? 0 : 1]![n % 2]!;
      this.bird.current?.set({ paths: frame.paths, x: snap(b.x), y: snap(b.y + Math.sin(n / 2) * 4), opacity: 1 });
      if (b.x < -40 || b.x > geo.W + 40) {
        this.birdRun = null;
        this.bird.current?.set({ opacity: 0 });
        this.birdIn = 90 + rnd(120);
      }
    } else if (--this.birdIn <= 0 && !dark) {
      const dir = rnd(2) ? 1 : -1;
      this.birdRun = { x: dir > 0 ? -30 : geo.W + 30, y: geo.H * (0.14 + Math.random() * 0.2), dir };
    }
  }

  private play(frames: number, step: (f: number) => void, end?: () => void) {
    this.fx.push({ frames, f: 0, step, end });
    this.run();
  }

  private run() {
    if (this.timer) return;
    this.timer = setInterval(() => this.frame(), 50);
  }

  private frame() {
    const running = this.fx;
    this.fx = [];
    for (const fx of running) {
      if (fx.f < fx.frames) {
        fx.step(fx.f++);
        this.fx.push(fx);
      } else fx.end?.();
    }
    let alive = false;
    this.bitState.forEach((b, i) => {
      if (!b.on) return;
      b.life--;
      b.vy += b.g;
      b.x += b.vx + (b.sway ? Math.sin(b.life / 3) * b.sway : 0);
      b.y += b.vy;
      if (b.life <= 0) {
        b.on = false;
        this.bits[i]!.current?.set({ opacity: 0 });
      } else {
        alive = true;
        this.bits[i]!.current?.set({ x: snap(b.x), y: snap(b.y), opacity: b.life < 3 ? 0.5 : 1 });
      }
    });
    if (!alive && this.fx.length === 0) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private spray(x: number, y: number, count: number, colors: string[], shape: { speed?: number; up?: number; g?: number; life?: number; size?: number; sway?: number; wide?: number } = {}) {
    const { speed = 5, up = 6, g = 0.9, life = 12, size = 4, sway = 0, wide = 12 } = shape;
    let made = 0;
    for (let i = 0; i < BITS && made < count; i++) {
      const b = this.bitState[i]!;
      if (b.on) continue;
      made++;
      Object.assign(b, { on: true, x: x + rnd(wide) - wide / 2, y: y + rnd(8) - 4, vx: (Math.random() - 0.5) * speed, vy: -Math.random() * up, g, life: life + rnd(5), sway });
      this.bits[i]!.current?.set({ fill: colors[rnd(colors.length)]!, w: size, h: size, x: snap(b.x), y: snap(b.y), opacity: 1 });
    }
    this.run();
  }

  /** A click anywhere nothing in front handled it. */
  click(px: number, py: number) {
    const { geo, island, dark, cast } = this.env;
    const critter = this.herd.findIndex((c) => px >= c.x - 4 && px <= c.x + 24 && py >= c.y - 4 && py <= c.y + 26);
    if (critter >= 0) {
      const c = this.herd[critter]!;
      c.wait = 8;
      this.item.current?.set({ paths: cast.heart.paths, viewBox: [cast.heart.w, cast.heart.h], w: cast.heart.w, h: cast.heart.h, x: c.x + 3, y: c.y - 14, opacity: 1, scale: 0.6 });
      this.play(
        10,
        (f) => {
          this.critters[critter]!.current?.set({ y: c.y - [8, 14, 16, 14, 8, 0, 4, 6, 4, 0][f]!, scale: f === 0 ? 0.85 : 1 });
          this.item.current?.set({ y: c.y - 14 - f * 2, scale: f < 2 ? 1.2 : 1, opacity: f > 7 ? 0.5 : 1 });
        },
        () => {
          this.item.current?.set({ opacity: 0 });
          this.seat(c, critter);
        },
      );
      return;
    }
    const tx = Math.floor((px - geo.ix) / PX);
    const ty = Math.floor((py - geo.iy) / PX);
    const id = tx >= 0 && ty >= 0 && tx < island.canvas.wide && ty < island.canvas.tall ? island.canvas.ids[ty * island.canvas.wide + tx]! : 0;
    if (id) return this.touch(Math.floor(id / 4), id % 4, px, py);
    const [ox, oy] = ORBIT[this.phase]!;
    const orbX = Math.max(60, Math.min(geo.W - 110, geo.cx + ox));
    const orbY = oy * Math.min(1, geo.H / 940);
    if (px >= orbX - 10 && px <= orbX + 58 && py >= orbY - 10 && py <= orbY + 58) {
      this.phase = (this.phase + 1) % PHASES;
      this.placeOrb(true);
      this.env.nudge();
      return;
    }
    const cloud = this.cloudAt.findIndex((c) => px >= c.x && px <= c.x + 190 && py >= c.y && py <= c.y + 90);
    if (cloud >= 0) {
      const c = this.cloudAt[cloud]!;
      this.clouds[cloud]!.current?.set({ y: c.y + 4 });
      this.play(
        14,
        (f) => {
          if (f === 1) this.clouds[cloud]!.current?.set({ y: c.y });
          if (f % 2 === 0) this.spray(c.x + 40 + rnd(110), c.y + 70, 2, dark ? ["#8fa6e8", "#6f86d0"] : ["#5aa9e6", "#8cc8f2"], { speed: 0, up: 0, g: 1.2, life: 9, size: 4, wide: 4 });
        },
      );
      return;
    }
    if (dark) {
      this.item.current?.set({ paths: [{ d: "M0 0h12v2h-12zM10 2h8v2h-8zM16 4h6v2h-6z", fill: "#fff7d6" }], viewBox: [22, 6], w: 22, h: 6, x: snap(px), y: snap(py), opacity: 1, scale: 1 });
      this.play(9, (f) => this.item.current?.set({ x: snap(px + f * 22), y: snap(py + f * 8), opacity: f > 6 ? 0.4 : 1 }), () => this.item.current?.set({ opacity: 0 }));
    } else this.spray(px, py, 7, ["#ffffff", "#f1f6fb", "#dfeaf5"], { speed: 7, up: 3, g: 0.05, life: 12, size: 6, wide: 26 });
  }

  private touch(index: number, face: number, px: number, py: number) {
    const { land, pal, dark, items } = this.env;
    const g = land.model;
    const mat = g.v[index]!;
    const [i, j, k] = where(g, index);
    const held = hand.get();
    if (mat === Mat.water) {
      const tone = dark ? ["#9fc4f0", "#6f9ad8"] : ["#ffffff", "#c9ecfb"];
      this.spray(px, py, 6, tone, { speed: 6, up: 4, g: 0.6, life: 8, size: 4, wide: 10 });
      if (rnd(5) < 2) {
        const fish = this.env.cast.fish;
        const dir = rnd(2) ? 1 : -1;
        this.item.current?.set({ paths: fish.paths, viewBox: [fish.w, fish.h], w: fish.w, h: fish.h, x: px, y: py, opacity: 0, scale: 1 });
        this.play(11, (f) => this.item.current?.set({ x: snap(px - 6 + dir * f * 3), y: snap(py - 6 - f * (10 - f) * 1.2), opacity: f < 1 ? 0 : 1 }), () => {
          this.item.current?.set({ opacity: 0 });
          this.spray(px + dir * 30, py, 4, tone, { speed: 4, up: 3, g: 0.6, life: 6, wide: 6 });
        });
      }
      return;
    }
    if (mat === Mat.window || mat === Mat.lamp) {
      if (g.flipped.has(index)) g.flipped.delete(index);
      else g.flipped.add(index);
      this.spray(px, py, 5, ["#fff3b0", "#ffd86a"], { speed: 5, up: 5, g: 0.5, life: 7, size: 2, wide: 8 });
      this.env.repaint();
      return;
    }
    if (SOFT.has(mat)) {
      let leaf = mat;
      for (let up = 0; leaf === Mat.trunk && up < 6; up++) leaf = get(g, i, j, k + up) || Mat.trunk;
      const colors = crumbs(leaf === Mat.trunk ? Mat.leaf : leaf, pal);
      this.spray(px, py - 10, 9, colors, { speed: 5, up: 1, g: 0.12, life: 22, size: 4, sway: 1.6, wide: 50 });
      return;
    }
    if (FIXED.has(mat) || this.busy) return;
    const target: [number, number, number] = face === TOP ? [i, j, k + 1] : face === LEFT ? [i, j + 1, k] : face === RIGHT ? [i + 1, j, k] : [i, j, k];
    const [bx, by] = this.at(i, j, k);
    if (held.mat && target[0] < g.n && target[1] < g.m && target[2] < g.z - 2 && !get(g, ...target)) {
      put(g, ...target, held.mat);
      hand.set({ mat: 0, art: null });
      const [x, y] = this.at(...target);
      this.env.repaint();
      this.mark.current?.set({ x: x - HALF * PX, y: y - (HALF / 2) * PX, opacity: 0.9 });
      this.play(3, () => {}, () => this.mark.current?.set({ opacity: 0 }));
      this.spray(x, y + 12, 8, dark ? ["#c9cde6", "#8e93b8"] : ["#ffffff", "#e8e2d2"], { speed: 7, up: 2, g: 0.1, life: 7, size: 4, wide: 26 });
      return;
    }
    this.busy = true;
    const corner = { x: bx - HALF * PX, y: by - (HALF / 2) * PX };
    this.mark.current?.set({ ...corner, opacity: 0.9 });
    this.play(
      7,
      (f) => {
        if (f >= 1) this.crack.current?.set({ ...corner, paths: MARKS.cracks[Math.min(2, Math.floor((f - 1) / 2))]!.paths, opacity: 0.85 });
      },
      () => {
        this.busy = false;
        this.mark.current?.set({ opacity: 0 });
        this.crack.current?.set({ opacity: 0 });
        if (g.v[index] !== mat) return;
        g.v[index] = Mat.none;
        g.lights = g.lights.filter((light) => light !== index);
        this.env.repaint();
        this.spray(bx, by + 8, 14, crumbs(mat, pal), { speed: 9, up: 9, g: 1.1, life: 11, size: 4, wide: 20 });
        const art = items.get(mat);
        if (!art) return;
        this.item.current?.set({ paths: art.paths, viewBox: [art.w, art.h], w: art.w, h: art.h, x: corner.x, y: corner.y, opacity: 1, scale: 0.5 });
        const home = hand.target;
        const takes = Boolean(home) && !hand.get().mat;
        this.play(
          takes ? 20 : 12,
          (f) => {
            if (f < 6 || !home) return void this.item.current?.set({ y: corner.y - [10, 16, 18, 16, 10, 0][Math.min(5, f)]!, scale: f === 0 ? 0.6 : f === 1 ? 0.85 : 0.7, opacity: !takes && f > 9 ? 0.4 : 1 });
            if (!takes) return void this.item.current?.set({ opacity: f > 9 ? 0.4 : 1 });
            const t = (f - 5) / 14;
            this.item.current?.set({ x: snap(corner.x + (home.x - 16 - corner.x) * t), y: snap(corner.y + (home.y - 16 - corner.y) * t - Math.sin(t * Math.PI) * 60) });
          },
          () => {
            this.item.current?.set({ opacity: 0 });
            if (takes) hand.set({ mat, art });
          },
        );
      },
    );
  }
}

type Place = { left?: number; right?: number; top?: number; bottom?: number };

function Layer({ art, at, opacity = 1, reference }: { art: Art; at?: Place; opacity?: number; reference?: RefObject<HostElement | null> }) {
  return <vector ref={reference} inert absolute={at ?? ORIGIN} w={art.w} h={art.h} viewBox={[art.w, art.h]} paths={art.paths} opacity={opacity} />;
}

/** Art painted once: the engine keeps an element's build while it has an id and nothing on it changes, so what moves is the box around it. */
function Still({ id, art, at, opacity = 1, reference }: { id: string; art: Art; at?: Place; opacity?: number; reference?: RefObject<HostElement | null> }) {
  return (
    <box ref={reference} inert absolute={at ?? ORIGIN} w={art.w} h={art.h} opacity={opacity}>
      <vector id={id} inert w={art.w} h={art.h} viewBox={[art.w, art.h]} paths={art.paths} />
    </box>
  );
}

const BLANK: Art = { w: 32, h: 32, paths: [] };
const BREAKABLE = [Mat.grass, Mat.dirt, Mat.stone, Mat.sand, Mat.plank, Mat.wall, Mat.roof, Mat.brick, Mat.ore, Mat.path, Mat.snow, Mat.cloud];

/** The world behind the app: a block island adrift in the sky that keeps living and answers every click. */
export function Scene() {
  const dark = useTokens().dark;
  const live = useSceneLive();
  const vw = useViewport((w) => Math.round(w));
  const vh = useViewport((_, h) => Math.round(h));
  const [size, setSize] = useState({ w: vw, h: vh });
  useEffect(() => {
    if (size.w === vw && size.h === vh) return;
    const id = setTimeout(() => setSize({ w: vw, h: vh }), 160);
    return () => clearTimeout(id);
  }, [vw, vh, size]);
  const [phase, setPhase] = useState(1);
  const [rev, setRev] = useState(0);
  const bands = useMemo(() => skyBands(dark, phase), [dark, phase]);
  const haze = parseInt(bands[2]!.slice(1), 16) + 1;
  const pal = useMemo(() => makePalette(dark, haze), [dark, haze]);
  const land = useMemo(() => makeIsland(), []);
  const island = useMemo<Painted>(() => {
    void rev;
    const { wide, tall } = sizeOf(land.model);
    const canvas = makeCanvas(wide, tall);
    paintModel(land.model, pal, canvas, { night: dark });
    return { canvas, art: artOf(canvas) };
  }, [land, pal, dark, rev]);
  const far = useMemo(() => {
    const paint = (model: ReturnType<typeof makeIslet>, tint: number) => {
      const { wide, tall } = sizeOf(model);
      const canvas = makeCanvas(wide, tall);
      paintModel(model, pal, canvas, { night: dark, tint });
      return artOf(canvas);
    };
    return {
      islets: [paint(makeIslet(1, 2.6), 0.38), paint(makeIslet(5, 1.7), 0.5), paint(makeIslet(4, 2.1), 0.3)],
      clouds: Array.from({ length: CLOUDS }, (_, i) => paint(makeCloud(i * 3 + 1), i % 2 ? 0.12 : 0)),
    };
  }, [pal, dark]);
  const floor = useMemo(() => {
    const wide = Math.ceil(size.w / PX);
    const canvas = makeCanvas(wide, 76);
    for (let row = 0; row < 2; row++) {
      for (let x = -40 - row * 26, n = row * 7; x < wide; x += 52, n++) {
        paintModel(makeCloud(n * 5 + row), pal, canvas, { ox: x, oy: 4 + row * 22 + (n % 3) * 4, night: dark, tint: row ? 0 : 0.16 });
      }
    }
    const top = pal.cold[Mat.cloud * 6 + 1]!;
    for (let y = 58; y < 76; y++) for (let x = 0; x < wide; x++) canvas.color[y * wide + x] = top;
    return artOf(canvas);
  }, [size.w, pal, dark]);
  const stars = useMemo(() => {
    const wide = Math.ceil(size.w / PX);
    const tall = Math.ceil((size.h * 0.72) / PX);
    const buffer = new Int32Array(wide * tall);
    const ink = [0xdfe6ff + 1, 0x9fa9d6 + 1, 0x6f78a8 + 1];
    for (let n = 0; n < Math.round((wide * tall) / 2600); n++) {
      const x = (Math.imul(n + 1, 2654435761) >>> 0) % wide;
      const y = (Math.imul(n + 7, 40503 * 977) >>> 0) % tall;
      buffer[y * wide + x] = ink[n % 3]!;
      if (n % 9 === 0 && x > 1 && y > 1 && x < wide - 1 && y < tall - 1) for (const [a, b] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) buffer[(y + b!) * wide + x + a!] = ink[1]!;
    }
    return { w: wide * PX, h: tall * PX, paths: trace(buffer, wide, tall) };
  }, [size]);
  const cast = useMemo(() => makeCast(dark), [dark]);
  const items = useMemo(() => new Map(BREAKABLE.map((mat) => [mat, blockArt(mat, pal)])), [pal]);

  const geo = useMemo<Geo>(() => {
    const g = land.model;
    const [sx, sy] = spot(g, (g.n - 1) / 2, (g.m - 1) / 2, land.ground);
    const cx = snap(Math.max(size.w - 344, size.w / 2));
    const cy = snap(size.h * 0.46);
    return { W: size.w, H: size.h, cx, cy, ix: cx - (sx + HALF) * PX, iy: cy - (sy + HALF / 2) * PX };
  }, [land, size]);

  const life = useMemo(() => new Life(), []);
  life.env = { geo, land, island, pal, cast, dark, items, repaint: () => setRev((n) => n + 1), nudge: () => setPhase((p) => (p + 1) % PHASES) };
  useEffect(() => life.arrange(), [life, geo, cast, dark]);
  useEffect(() => () => life.dispose(), [life]);
  useSceneTick(() => life.tick(), { fps: 4, idleFps: 0 });

  const smoke = dark ? "#5a5f86" : "#fbfaf5";
  const water = hexOf(pal.cold[Mat.water * 6 + 0]!);
  const isletAt = [
    { left: snap(geo.cx + 250), top: snap(geo.H * 0.1) },
    { left: snap(geo.cx - 560), top: snap(geo.H * 0.16) },
    { left: snap(geo.cx - 1010), top: snap(geo.H * 0.5) },
  ];
  const stride = Math.round(geo.H / BANDS / PX) * PX;
  return (
    <box absolute={FULL} clip={0} fill={bands[BANDS - 1]}>
      {bands.slice(0, BANDS - 1).map((fill, i) => (
        <box key={i} inert absolute={{ left: 0, right: 0, top: i * stride }} h={stride} fill={fill} />
      ))}
      {dark ? <Still id="bw-stars" art={stars} /> : null}
      {dark
        ? life.twinkles.map((ref, i) => <box key={i} ref={ref} inert absolute={{ left: snap(geo.W * [0.12, 0.31, 0.47, 0.66, 0.9][i]!), top: snap(geo.H * [0.2, 0.09, 0.3, 0.13, 0.26][i]!) }} w={4} h={4} fill="#ffffff" />)
        : null}
      <box ref={life.orb} inert absolute={ORIGIN} w={48} h={48}>
        <box absolute={{ left: -8, top: -8 }} w={64} h={64} fill="#ffffff" opacity={dark ? 0.07 : 0.22} />
        <box absolute={ORIGIN} w={48} h={48} fill={dark ? "#e9ecf7" : "#fff2a8"} />
        <box absolute={{ left: 4, top: 4 }} w={dark ? 12 : 40} h={dark ? 12 : 40} fill={dark ? "#c5cbe0" : "#fffbe0"} />
        {dark ? <box absolute={{ left: 28, top: 22 }} w={8} h={8} fill="#c5cbe0" /> : null}
        {dark ? <box absolute={{ left: 14, top: 32 }} w={4} h={4} fill="#c5cbe0" /> : null}
      </box>
      {far.islets.map((art, i) => (
        <Still key={i} id={`bw-islet-${i}`} art={art} at={isletAt[i]} reference={life.islets[i]} />
      ))}
      {far.clouds.map((art, i) => (
        <Still key={i} id={`bw-cloud-${i}`} art={art} reference={life.clouds[i]} opacity={0} />
      ))}
      <Still id="bw-floor" art={floor} at={{ left: 0, bottom: 0 }} />
      <Still id="bw-island" art={island.art} at={{ left: geo.ix, top: geo.iy }} />
      {life.streaks.map((ref, i) => (
        <box key={i} ref={ref} inert absolute={ORIGIN} w={2} h={10 + (i % 3) * 4} fill={water} opacity={0} />
      ))}
      {life.glints.map((ref, i) => {
        const [x, y] = life.at(...land.pond[(i * 5 + 2) % land.pond.length]!);
        return <box key={i} ref={ref} inert absolute={{ left: x - 4 + i * 2, top: y - 2 + (i % 2) * 2 }} w={8} h={2} fill={water} opacity={0} />;
      })}
      <box ref={life.extra} inert absolute={ORIGIN} w={2} h={32} fill={dark ? "#3a3550" : "#5b4636"} />
      {life.flag.map((ref, i) => (
        <box key={i} ref={ref} inert absolute={ORIGIN} w={i ? 12 : 14} h={8} fill={dark ? "#b0506a" : "#e5484d"} opacity={0} />
      ))}
      {life.puffs.map((ref, i) => (
        <box key={i} ref={ref} inert absolute={ORIGIN} w={4} h={4} fill={smoke} opacity={0} />
      ))}
      {life.critters.map((ref, i) => (
        <Still key={i} id={`bw-critter-${i}`} art={cast.sprout[i % cast.sprout.length]!} reference={ref} opacity={0} />
      ))}
      <Layer art={{ ...cast.bird[0]![0]!, paths: [] }} reference={life.bird} opacity={0} />
      {dark ? life.flies.map((ref, i) => <box key={i} ref={ref} inert absolute={ORIGIN} w={PX} h={PX} fill="#f6ee8a" opacity={0} />) : null}
      <Layer art={MARKS.outline} reference={life.mark} opacity={0} />
      <Layer art={{ ...MARKS.outline, paths: [] }} reference={life.crack} opacity={0} />
      <Layer art={BLANK} reference={life.item} opacity={0} />
      {life.bits.map((ref, i) => (
        <box key={i} ref={ref} inert absolute={ORIGIN} w={4} h={4} opacity={0} />
      ))}
      <box
        absolute={FULL}
        cursor={live ? "pointer" : undefined}
        id="bw-ground"
        onDrag={(d) => {
          if (d.phase !== "start") return;
          wakeScene();
          life.click(d.x, d.y);
        }}
      />
    </box>
  );
}
