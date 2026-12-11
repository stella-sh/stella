import type { VectorPath } from "../../rune";
import { n, oval } from "./paint";

/** A garden spirit's drawing box: it stands on the bottom edge, centred. */
export const PIP = { w: 48, h: 60 };

export type Coat = { body: string; shade: string; cap: string; capLight: string; eye: string; blush: string };
export type Eyes = "open" | "shut" | "wide" | "glad";
export type Pose = {
  /** How far it is pressed down (above 0) or stretched up (below). */
  squash: number;
  /** Where it looks, -1 (left) to 1. */
  look: number;
  eyes: Eyes;
  /** Which foot is off the ground: 0 neither, 1 the left, 2 the right. */
  step: 0 | 1 | 2;
  /** Which way the sprout on its cap leans, -1 to 1. */
  sprout: number;
  /** How warm its cheeks are, 0 to 1. */
  glow: number;
};

export const poseKey = (p: Pose) => `${Math.round(p.squash * 25)}|${Math.round(p.look * 2)}|${p.eyes}|${p.step}|${Math.round(p.sprout * 2)}|${Math.round(p.glow * 2)}`;

/**
 * A garden spirit: a seed with a cap, two small eyes and two smaller feet. `kind` picks its cap:
 * an acorn's, a tuft of moss with a sprout, or a fallen petal.
 */
export function drawSpirit(kind: number, coat: Coat, pose: Pose): VectorPath[] {
  const squash = Math.round(pose.squash * 25) / 25;
  const look = Math.round(pose.look * 2) / 2;
  const lean = Math.round(pose.sprout * 2) / 2;
  const cx = 24;
  const floor = 55;
  const rx = 15 * (1 + squash * 0.9);
  const tall = 32 * (1 - squash);
  const top = floor - tall;
  const cy = floor - tall / 2;
  const brim = top + tall * 0.37;
  const out: VectorPath[] = [];

  out.push({ d: oval(cx - 6.5, floor + 2.4 - (pose.step === 1 ? 3 : 0), 4.2, 2.5), fill: coat.shade });
  out.push({ d: oval(cx + 6.5, floor + 2.4 - (pose.step === 2 ? 3 : 0), 4.2, 2.5), fill: coat.shade });
  out.push({
    d: `M${cx} ${n(top)}C${n(cx + rx * 0.78)} ${n(top)} ${n(cx + rx)} ${n(cy - tall * 0.16)} ${n(cx + rx)} ${n(cy + tall * 0.14)}C${n(cx + rx)} ${n(floor - 1)} ${n(cx + rx * 0.58)} ${floor} ${cx} ${floor}C${n(cx - rx * 0.58)} ${floor} ${n(cx - rx)} ${n(floor - 1)} ${n(cx - rx)} ${n(cy + tall * 0.14)}C${n(cx - rx)} ${n(cy - tall * 0.16)} ${n(cx - rx * 0.78)} ${n(top)} ${cx} ${n(top)}Z`,
    fill: coat.body,
  });
  out.push({ d: oval(cx + rx * 0.3, cy + tall * 0.24, rx * 0.6, tall * 0.2), fill: coat.shade, opacity: 0.55 });

  const [left, right] = [cx - rx * 0.99 - 1.4, cx + rx * 0.99 + 1.4];
  out.push({
    d: `M${n(left)} ${n(brim)}C${n(cx - rx * 1.04)} ${n(top - 7.5)} ${n(cx + rx * 1.04)} ${n(top - 7.5)} ${n(right)} ${n(brim)}Q${n(cx + rx * 0.66)} ${n(brim + 4)} ${n(cx + rx * 0.33)} ${n(brim + 1)}Q${cx} ${n(brim + 4.4)} ${n(cx - rx * 0.33)} ${n(brim + 1)}Q${n(cx - rx * 0.66)} ${n(brim + 4)} ${n(left)} ${n(brim)}Z`,
    fill: coat.cap,
  });
  out.push({ d: oval(cx - rx * 0.4, top + tall * 0.08, rx * 0.32, 2.3), fill: coat.capLight, opacity: 0.85 });

  const tip = top - 2;
  if (kind % 3 === 0) {
    out.push({ d: `M${cx} ${n(tip + 1)}Q${n(cx + 0.5 + lean * 2)} ${n(tip - 5)} ${n(cx + 3 + lean * 4)} ${n(tip - 7)}`, stroke: coat.cap, strokeWidth: 2.4, cap: "round" });
    for (const [dx, dy] of [[4, 4.5], [-2, 7], [8.5, 8.5], [-8, 9.5]] as const) out.push({ d: oval(cx + dx, top + dy, 1, 0.8), fill: coat.capLight, opacity: 0.7 });
  } else if (kind % 3 === 1) {
    const [sx, sy] = [cx + lean * 2.4, tip - 6];
    out.push({ d: `M${cx} ${n(tip + 1)}Q${n(cx + lean)} ${n(tip - 3)} ${n(sx)} ${n(sy)}`, stroke: coat.capLight, strokeWidth: 1.5, cap: "round" });
    out.push({ d: `M${n(sx)} ${n(sy)}Q${n(sx - 7)} ${n(sy - 5.5)} ${n(sx - 9.5)} ${n(sy + 0.5)}Q${n(sx - 4.5)} ${n(sy + 2.5)} ${n(sx)} ${n(sy)}Z`, fill: coat.capLight });
    out.push({ d: `M${n(sx)} ${n(sy)}Q${n(sx + 6)} ${n(sy - 7)} ${n(sx + 9.5)} ${n(sy - 2)}Q${n(sx + 5)} ${n(sy + 1.5)} ${n(sx)} ${n(sy)}Z`, fill: coat.capLight });
  } else {
    const [sx, sy] = [cx + 1 + lean * 3, tip - 8];
    out.push({ d: `M${n(cx - 2)} ${n(tip + 2)}Q${n(cx - 5 + lean * 2)} ${n(tip - 5)} ${n(sx)} ${n(sy)}Q${n(cx + 5 + lean * 2)} ${n(tip - 3)} ${n(cx + 2.5)} ${n(tip + 2)}Z`, fill: coat.capLight });
  }

  const eyeY = brim + 5.6 + tall * 0.03;
  const drift = look * 2.4;
  const cheeks = 0.42 + pose.glow * 0.5;
  out.push({ d: oval(cx - 9.2 + drift * 0.7, eyeY + 4.4, 2.8, 1.7), fill: coat.blush, opacity: cheeks });
  out.push({ d: oval(cx + 9.2 + drift * 0.7, eyeY + 4.4, 2.8, 1.7), fill: coat.blush, opacity: cheeks });
  for (const side of [-1, 1]) {
    const ex = cx + side * 5.2 + drift;
    if (pose.eyes === "shut") out.push({ d: `M${n(ex - 2)} ${n(eyeY)}Q${n(ex)} ${n(eyeY + 1.6)} ${n(ex + 2)} ${n(eyeY)}`, stroke: coat.eye, strokeWidth: 1.2, cap: "round" });
    else if (pose.eyes === "glad") out.push({ d: `M${n(ex - 2.2)} ${n(eyeY + 1)}Q${n(ex)} ${n(eyeY - 2.4)} ${n(ex + 2.2)} ${n(eyeY + 1)}`, stroke: coat.eye, strokeWidth: 1.3, cap: "round" });
    else {
      const size = pose.eyes === "wide" ? 2.6 : 1.9;
      out.push({ d: oval(ex, eyeY, size * 0.92, size), fill: coat.eye });
      out.push({ d: oval(ex - 0.6 + look * 0.4, eyeY - 0.7, 0.62, 0.62), fill: "#ffffff", opacity: 0.9 });
    }
  }
  if (pose.eyes === "wide") out.push({ d: oval(cx + drift, eyeY + 5.2, 1.1, 1.3), fill: coat.eye, opacity: 0.8 });
  return out;
}
