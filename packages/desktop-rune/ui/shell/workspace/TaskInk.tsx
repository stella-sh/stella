import { memo, useEffect, useRef, useState } from "react";
import { TRACE_SLOT_MS, type TaskTrace } from "@stella/contracts/backend/activity";
import type { HostElement } from "../../../host/reconciler";
import type { VectorPath } from "../../../host/rune-jsx/props";
import { useDocumentVisible } from "@/shared/hooks/use-document-visible";
import { useWindowFocus } from "@/shared/hooks/use-window-focus";
import { useReducedMotion } from "@/shared/lib/interface-preferences";
import { useRetainedSurfaceActive, useSurfaceCovered } from "../../kit";
import { useTokens } from "../../theme";

export type InkState = "work" | "wait" | "paused";

const PITCH = 3;
const G = 2;
const LEAD = 14;
const LAND_MS = 420;
const MIN_DRAW_MS = 33;
const LEVELS = 32;
const PACE_SCALE = 0.4;

const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
const ease = (v: number) => {
  const x = clamp01(v);
  return x * x * (3 - 2 * x);
};
const pop = (v: number) => {
  const x = clamp01(v) - 1;
  return 1 + 2.4 * x * x * x + 1.4 * x * x;
};
const sat = (v: number, half: number) => 1 - Math.exp(-v / half);
const press = (rate: number) => 1 - Math.exp(-Math.pow(rate / 1.3, 1.5));
const wet = (still: number, rate: number) => 0.92 - 0.78 * ease((still - 2) / 14) * (1 - clamp01(rate / 0.15));

const bell = (sigma: number): number[] => {
  const radius = Math.ceil(sigma * G * 2.6);
  const out: number[] = [];
  let sum = 0;
  for (let j = -radius; j <= radius; j += 1) {
    const v = Math.exp(-0.5 * (j / (sigma * G)) ** 2);
    out.push(v);
    sum += v;
  }
  return out.map((v) => v / sum);
};
const NEAR = bell(1.25);
const WIDE = bell(1.9);

const smooth = (bins: Float64Array, kernel: number[]): Float64Array => {
  const radius = (kernel.length - 1) / 2;
  const n = bins.length;
  const out = new Float64Array(n);
  for (let k = 0; k < n; k += 1) {
    let sum = 0;
    let weight = 0;
    const to = Math.min(radius, n - 1 - k);
    for (let j = -radius; j <= to; j += 1) {
      const w = kernel[j + radius]!;
      weight += w;
      if (k + j >= 0) sum += bins[k + j]! * w;
    }
    out[k] = (sum * G) / Math.max(0.6, weight);
  }
  return out;
};

const f1 = (v: number) => (Math.round(v * 10) / 10).toString();

const capRight = (x: number, y: number, r: number, rx: number) => {
  const k = r * 0.5523;
  const kx = rx * 0.5523;
  return `C${f1(x + kx)} ${f1(y - r)} ${f1(x + rx)} ${f1(y - k)} ${f1(x + rx)} ${f1(y)}C${f1(x + rx)} ${f1(y + k)} ${f1(x + kx)} ${f1(y + r)} ${f1(x)} ${f1(y + r)}`;
};
const capLeft = (x: number, y: number, r: number, rx: number) => {
  const k = r * 0.5523;
  const kx = rx * 0.5523;
  return `C${f1(x - kx)} ${f1(y + r)} ${f1(x - rx)} ${f1(y + k)} ${f1(x - rx)} ${f1(y)}C${f1(x - rx)} ${f1(y - k)} ${f1(x - kx)} ${f1(y - r)} ${f1(x)} ${f1(y - r)}`;
};
const DOT_R = 0.75;
const CAP_GAP = 0.75;
const dot = (x: number, y: number, r: number) => {
  const k = r * 0.5523;
  return `M${f1(x - r)} ${f1(y)}C${f1(x - r)} ${f1(y - k)} ${f1(x - k)} ${f1(y - r)} ${f1(x)} ${f1(y - r)}C${f1(x + k)} ${f1(y - r)} ${f1(x + r)} ${f1(y - k)} ${f1(x + r)} ${f1(y)}C${f1(x + r)} ${f1(y + k)} ${f1(x + k)} ${f1(y + r)} ${f1(x)} ${f1(y + r)}C${f1(x - k)} ${f1(y + r)} ${f1(x - r)} ${f1(y + k)} ${f1(x - r)} ${f1(y)}Z`;
};

export type InkScene = {
  counts: ReadonlyMap<number, number>;
  firstSlot: number;
  waitFrom: number;
  now: number;
};

export type InkLook = { ink: string; dim: number; seed: number; w: number; h: number };

export const inkPaths = (scene: InkScene, look: InkLook): VectorPath[] => {
  const { w, h, dim } = look;
  const { now, firstSlot, waitFrom, counts } = scene;
  const n = (Math.ceil(w / PITCH) + LEAD) * G;
  const tip = w - 3.5;
  const cy = h / 2;
  const g0 = Math.floor(now * G);
  const x = new Float64Array(n);
  const at = new Float64Array(n);
  const bins = new Float64Array(n);
  const acted = new Uint8Array(n);
  const off = new Uint8Array(n);
  let from = n - 1;
  for (let k = 0; k < n; k += 1) {
    const gi = g0 - (n - 1 - k);
    const slot = Math.floor(gi / G);
    at[k] = Math.min(now, (gi + 0.5) / G);
    x[k] = tip - (now - at[k]!) * PITCH;
    if (x[k]! > -4 && k < from) from = k;
    off[k] = slot < firstSlot ? 2 : slot >= waitFrom ? 1 : 0;
    if (off[k] !== 0) continue;
    const count = counts.get(slot) ?? 0;
    bins[k] = (count * PACE_SCALE) / G;
    acted[k] = count > 0.2 ? 1 : 0;
  }
  const near = smooth(bins, NEAR);
  const wide = smooth(bins, WIDE);
  const y = new Float64Array(n);
  const half = new Float64Array(n);
  const level = new Float64Array(n);
  const RAMP = 3 * G;
  let lastOff = -Infinity;
  const toOff = new Float64Array(n);
  for (let k = 0; k < n; k += 1) {
    if (off[k] !== 0) lastOff = k;
    toOff[k] = k - lastOff;
  }
  let nextOff = Infinity;
  for (let k = n - 1; k >= 0; k -= 1) {
    if (off[k] !== 0) nextOff = k;
    toOff[k] = Math.min(toOff[k]!, nextOff - k);
  }
  let quiet = 0;
  for (let k = 0; k < n; k += 1) {
    quiet = acted[k] ? 0 : quiet + 1 / G;
    if (k < from || off[k] !== 0) continue;
    const p = press(near[k]!);
    const sway = sat(wide[k]!, 0.12) * ease(toOff[k]! / RAMP);
    y[k] = cy + sway * Math.sin(at[k]! * 0.7 + look.seed);
    half[k] = (0.45 + 6 * p) * ease((x[k]! + 1) / 16);
    level[k] = Math.round(clamp01(wet(quiet, near[k]!) * dim) * LEVELS) / LEVELS;
  }
  const byLevel = new Map<number, string>();
  const add = (lv: number, d: string) => byLevel.set(lv, (byLevel.get(lv) ?? "") + d);
  const dotX = (slot: number) => tip - (now - slot - 0.5) * PITCH;
  const capRoom = (edge: number, side: 1 | -1): number => {
    const beyond = edge + side;
    if (side === 1 && beyond >= n) return w - 0.5 - x[edge]!;
    if (beyond < 0 || beyond >= n || off[beyond] !== 1) return Infinity;
    const dx = dotX(Math.floor(at[beyond]!));
    return Math.abs(dx - x[edge]!) - DOT_R - CAP_GAP;
  };
  const capRx = (edge: number, side: 1 | -1, r: number) => Math.max(0.3, Math.min(r, capRoom(edge, side)));
  const lerp = (a: number, b: number, at: number) => {
    const t = x[b]! === x[a]! ? 0 : (at - x[a]!) / (x[b]! - x[a]!);
    return { y: y[a]! + (y[b]! - y[a]!) * t, half: half[a]! + (half[b]! - half[a]!) * t };
  };
  let k = from;
  while (k < n) {
    if (off[k] !== 0) {
      k += 1;
      continue;
    }
    let e = k;
    while (e + 1 < n && off[e + 1] === 0) e += 1;
    let i = k;
    let start = { x: x[k]!, y: y[k]!, half: half[k]!, cap: k > from };
    while (i <= e) {
      let j = i;
      while (j + 1 <= e && level[j + 1] === level[i]) j += 1;
      const last = j === e;
      let end: { x: number; y: number; half: number; cap: boolean };
      if (last) end = { x: x[e]!, y: y[e]!, half: half[e]!, cap: true };
      else {
        const cut = Math.min(x[j + 1]!, Math.max(x[j]!, Math.ceil(x[j]!)));
        end = { x: cut, ...lerp(j, j + 1, cut), cap: false };
      }
      let top = `M${f1(start.x)} ${f1(start.y - start.half)}`;
      let bottom = "";
      for (let q = i; q <= j; q += 1) {
        if (x[q]! <= start.x || x[q]! >= end.x) continue;
        top += `L${f1(x[q]!)} ${f1(y[q]! - half[q]!)}`;
        bottom = `L${f1(x[q]!)} ${f1(y[q]! + half[q]!)}${bottom}`;
      }
      top += `L${f1(end.x)} ${f1(end.y - end.half)}`;
      top += end.cap ? capRight(end.x, end.y, end.half, capRx(e, 1, end.half)) : `L${f1(end.x)} ${f1(end.y + end.half)}`;
      top += `${bottom}L${f1(start.x)} ${f1(start.y + start.half)}`;
      if (start.cap) top += capLeft(start.x, start.y, start.half, capRx(k, -1, start.half));
      if (level[i]! > 0) add(level[i]!, `${top}Z`);
      start = { ...end, cap: false };
      i = j + 1;
    }
    k = e + 1;
  }
  const paths: VectorPath[] = [];
  for (const [lv, d] of byLevel) paths.push({ d, fill: look.ink, opacity: lv });
  let dots = "";
  for (let slot = Math.floor(at[from]!); slot + 0.5 <= now; slot += 1) {
    if (slot < firstSlot || slot < waitFrom) continue;
    const dx = dotX(slot);
    if (dx > 0) dots += dot(dx, cy, DOT_R * ease((dx + 1) / 16));
  }
  if (dots) paths.push({ d: dots, fill: look.ink, opacity: 0.42 * dim });
  return paths;
};

const useNowSlot = (live: boolean): number => {
  const [slot, setSlot] = useState(() => Math.floor(Date.now() / TRACE_SLOT_MS));
  useEffect(() => {
    if (!live) return;
    let timer: number;
    const arm = () => {
      const now = Date.now();
      setSlot(Math.floor(now / TRACE_SLOT_MS));
      timer = window.setTimeout(arm, TRACE_SLOT_MS - (now % TRACE_SLOT_MS) + 20);
    };
    arm();
    return () => window.clearTimeout(timer);
  }, [live]);
  return slot;
};

const TIP = 1 - 1e-3;

const sceneOf = (trace: TaskTrace, state: InkState, nowSlot: number, startedAtMs: number | null | undefined): InkScene => {
  const last = Math.floor(trace.at / TRACE_SLOT_MS);
  const first = last - trace.acts.length + 1;
  const counts = new Map<number, number>();
  let lastBusy = first - 1;
  trace.acts.forEach((count, index) => {
    if (count <= 0) return;
    counts.set(first + index, count);
    lastBusy = first + index;
  });
  const started = startedAtMs ? Math.floor(startedAtMs / TRACE_SLOT_MS) : first;
  const end = state === "paused" ? Math.min(nowSlot, lastBusy + 1) : Math.max(nowSlot, last);
  return { counts, firstSlot: Math.min(started, first), waitFrom: state === "wait" ? lastBusy + 1 : Infinity, now: end + TIP };
};

const blend = (a: InkScene, b: InkScene, p: number): InkScene => {
  const counts = new Map<number, number>();
  const grow = pop(p);
  const fall = ease(p);
  for (const [slot, to] of b.counts) {
    const was = a.counts.get(slot) ?? 0;
    counts.set(slot, was + (to - was) * (to >= was ? grow : fall));
  }
  for (const [slot, was] of a.counts) if (!b.counts.has(slot)) counts.set(slot, was * (1 - fall));
  return { counts, firstSlot: b.firstSlot, waitFrom: b.waitFrom, now: a.now + (b.now - a.now) * fall };
};

const seedOf = (id: string) => {
  let hash = 0;
  for (let i = 0; i < id.length; i += 1) hash = (hash * 31 + id.charCodeAt(i)) | 0;
  return ((hash >>> 0) % 6283) / 1000;
};

export const TaskInk = memo(function TaskInk({
  trace,
  state,
  id,
  startedAtMs,
  w,
  h,
}: {
  trace: TaskTrace;
  state: InkState;
  id: string;
  startedAtMs?: number | null;
  w: number;
  h: number;
}) {
  const t = useTokens();
  const nowSlot = useNowSlot(state !== "paused");
  const reducedMotion = useReducedMotion();
  const documentVisible = useDocumentVisible();
  const surfaceActive = useRetainedSurfaceActive();
  const covered = useSurfaceCovered();
  const focused = useWindowFocus();
  const animate = documentVisible && surfaceActive && !covered && focused && !reducedMotion;
  const target = sceneOf(trace, state, nowSlot, startedAtMs);
  const look: InkLook = { ink: t.c.textStrong, dim: state === "paused" ? 0.6 : 1, seed: seedOf(id), w, h };
  const targetKey = `${Math.floor(trace.at / TRACE_SLOT_MS)}|${trace.acts.join(",")}|${target.firstSlot}|${target.waitFrom}|${target.now}`;
  const lookKey = `${look.ink}|${look.dim}|${look.seed}|${w}|${h}`;
  const vector = useRef<HostElement | null>(null);
  const shown = useRef<{ scene: InkScene; key: string; look: string } | null>(null);
  const [initialPaths] = useState(() => {
    shown.current = { scene: target, key: targetKey, look: lookKey };
    return inkPaths(target, look);
  });
  const latest = useRef({ target, look });
  latest.current = { target, look };

  useEffect(() => {
    const { target: to, look: drawLook } = latest.current;
    const held = shown.current;
    if (held && held.key === targetKey && held.look === lookKey) return;
    const draw = (scene: InkScene, key: string) => {
      shown.current = { scene, key, look: lookKey };
      vector.current?.set({ paths: inkPaths(scene, drawLook) });
    };
    if (!animate || !held || held.key === targetKey) {
      draw(to, targetKey);
      return;
    }
    const from = held.scene;
    const start = performance.now();
    let drawn = 0;
    let frame = 0;
    const tick = () => {
      const now = performance.now();
      const progress = (now - start) / LAND_MS;
      if (progress >= 1) {
        draw(to, targetKey);
        return;
      }
      if (now - drawn >= MIN_DRAW_MS) {
        drawn = now;
        draw(blend(from, to, progress), "");
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [targetKey, lookKey, animate]);

  return <vector ref={vector} w={w} h={h} viewBox={[w, h]} cache inert shrink={false} paths={initialPaths} />;
});
