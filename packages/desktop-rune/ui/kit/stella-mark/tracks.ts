import type { Frame, Loop } from "../../../host/rune-jsx/props";

export type Pose = { x?: number; y?: number; scale?: number; rotate?: number; opacity?: number };

const same = (a: Pose, b: Pose) => a.x === b.x && a.y === b.y && a.scale === b.scale && a.rotate === b.rotate && a.opacity === b.opacity;

/** The smallest change worth a frame: a tenth of a point, or 1/128 of opacity. */
export type Grain = { pt: number; radius: number; opacity: number };

/**
 * Holds each value until it has moved by a grain, so a slow drift asks for a frame only when it
 * would show; values are rounded so equal poses compare equal.
 */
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

/**
 * The step Stella's status motion shares (spinners, shimmering labels):
 * on one beat, they all change on the same frames, so a window full of them draws 20 frames a
 * second rather than 20 for each.
 */
export const STATUS_STEP_MS = 50;

const F32_ULP_NEAR_1 = 2 ** -24;

/**
 * An engine sequence that holds each of `values` (one per `stepMs`) and jumps to the next using
 * `ease: "step"` (`Steps(1, End)`), so it asks for a frame only when the value changes and emits
 * a single keyframe per run (instead of two). Repeating loops wrap to the first value; one-shots
 * hold the last. Nothing moves when every value is the same: `null`, and the caller shows
 * `values[0]` as plain props.
 *
 * It starts on the window's beat of `stepMs` (`beat`), so every stepped loop at the same rate
 * steps on the same frames.
 */
export function steppedLoop(values: readonly Pose[], stepMs: number, opts: { repeat: boolean; origin?: [number, number] }): Loop | null {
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
    essential: true,
    period,
    ease: "step",
    beat: stepMs / 1000,
    ...(opts.repeat ? {} : { times: 1 }),
    ...(opts.origin ? { origin: opts.origin } : {}),
    frames,
  };
}
