import type { Frame, Loop } from "../../../host/rune-jsx/props";

export type Pose = { x?: number; y?: number; scale?: number; rotate?: number; opacity?: number };

const same = (a: Pose, b: Pose) => a.x === b.x && a.y === b.y && a.scale === b.scale && a.rotate === b.rotate && a.opacity === b.opacity;

export type Grain = { pt: number; radius: number; opacity: number };

export function settle(values: readonly Pose[], grain: Grain): Pose[] {
  const out: Pose[] = [];
  let held: Pose | null = null;
  const moved = (a: Pose, b: Pose) =>
    Math.abs((a.x ?? 0) - (b.x ?? 0)) >= grain.pt ||
    Math.abs((a.y ?? 0) - (b.y ?? 0)) >= grain.pt ||
    Math.abs((a.scale ?? 1) - (b.scale ?? 1)) * grain.radius >= grain.pt ||
    Math.abs((a.rotate ?? 0) - (b.rotate ?? 0)) * grain.radius >= grain.pt ||
    Math.abs((a.opacity ?? 1) - (b.opacity ?? 1)) >= grain.opacity;
  for (const v of values) {
    if (!held || moved(held, v)) held = round(v);
    out.push(held);
  }
  return out;
}

const round = (v: Pose): Pose => {
  const r: Pose = {};
  if (v.x !== undefined) r.x = Math.round(v.x * 1000) / 1000;
  if (v.y !== undefined) r.y = Math.round(v.y * 1000) / 1000;
  if (v.scale !== undefined) r.scale = Math.round(v.scale * 10000) / 10000;
  if (v.rotate !== undefined) r.rotate = Math.round(v.rotate * 10000) / 10000;
  if (v.opacity !== undefined) r.opacity = Math.round(v.opacity * 1000) / 1000;
  return r;
};

export const STATUS_STEP_MS = 50;

const F32_ULP_NEAR_1 = 2 ** -24;

export function steppedLoop(values: readonly Pose[], stepMs: number, opts: { repeat: boolean; origin?: [number, number]; essential?: boolean; live?: boolean }): Loop | null {
  if (!values.length) return null;
  const runs: { at: number; v: Pose }[] = [];
  values.forEach((v, k) => {
    if (!runs.length || !same(runs[runs.length - 1]!.v, v)) runs.push({ at: k, v });
  });
  if (runs.length < 2) return null;
  const period = (values.length * stepMs) / 1000;
  const frames: Frame[] = [];
  let last = -1;
  const push = (frac: number, v: Pose) => {
    let at = Math.fround(frac);
    if (at <= last) at = Math.fround(last + F32_ULP_NEAR_1 * 2);
    if (at <= last || at > 1) return;
    last = at;
    frames.push({ at, ...v });
  };
  for (const run of runs) {
    push(run.at / values.length, run.v);
  }
  const tail = opts.repeat ? runs[0]!.v : runs[runs.length - 1]!.v;
  if (last < 1) {
    frames.push({ at: 1, ...tail });
  } else if (frames.length > 0) {
    frames[frames.length - 1] = { at: 1, ...tail };
  }
  return {
    kind: "sequence",
    essential: opts.essential ?? true,
    ...(opts.live ? { live: true } : {}),
    period,
    ease: "step",
    beat: stepMs / 1000,
    ...(opts.repeat ? {} : { times: 1 }),
    ...(opts.origin ? { origin: opts.origin } : {}),
    frames,
  };
}
