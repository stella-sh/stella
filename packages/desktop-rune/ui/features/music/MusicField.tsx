import { memo, useEffect, useRef, useState } from "react";
import type { HostElement } from "../../../host/reconciler";
import type { VectorPath } from "../../../host/rune-jsx/props";
import { breathingAt, energyAt, type MusicEnergy, type MusicEnvelope } from "./envelope";

/**
 * The Music app's visual: a field of hairline ridges, each one the song's shape at one moment. The
 * newest is born at the bottom and the field drifts upward, so the last few seconds stay on screen
 * as terrain: the bass lifts the central rise, the top end roughens it, the loudness scales it.
 * Drawn from the song's real energy (engine `media.analyze`), only while it plays and is seen;
 * paused, it holds still; with nothing playing, it lies almost flat.
 */

const LINES = 24;
const POINTS = 56;
/** Seconds between two ridges. */
const ROW_S = 0.1;

export type MusicClock = { time: number; at: number; playing: boolean };

/** Value noise: smooth, repeatable bumps for ridge `row` along `u` (0–1). */
const hash = (n: number): number => {
  const x = Math.sin(n * 127.1 + 311.7) * 43758.5453;
  return x - Math.floor(x);
};
const noise = (u: number, row: number, bumps: number, salt: number): number => {
  const p = u * bumps;
  const i = Math.floor(p);
  const f = p - i;
  const s = f * f * (3 - 2 * f);
  const a = hash(i + row * 57.13 + salt);
  const b = hash(i + 1 + row * 57.13 + salt);
  return a + (b - a) * s;
};

const ridge = (row: number, energy: MusicEnergy, width: number, baseline: number, amp: number, still: boolean): string => {
  // Square roots: quiet passages still read, loud ones don't clip.
  const lift = still ? 0.04 : 0.12 + 0.88 * Math.sqrt(energy.low);
  const grit = still ? 0 : Math.sqrt(energy.high);
  const scale = still ? 1 : 0.25 + 0.75 * Math.sqrt(energy.level);
  let d = "";
  for (let i = 0; i <= POINTS; i += 1) {
    const u = i / POINTS;
    const centre = Math.exp(-(((u - 0.5) / 0.2) ** 2));
    const shoulders = Math.exp(-(((u - 0.5) / 0.36) ** 2));
    const body = centre * lift * (0.45 + 0.55 * noise(u, row, 5, 0));
    const fine = shoulders * grit * 0.32 * (noise(u, row, 17, 9.1) - 0.35);
    const h = Math.max(0, (body + fine) * scale) * amp;
    const x = u * width;
    const y = baseline - h;
    d += `${i === 0 ? "M" : "L"}${x.toFixed(1)} ${y.toFixed(1)}`;
  }
  return d;
};

export const MusicField = memo(function MusicField({
  envelope,
  clock,
  live,
  playing,
  color,
  ground,
  height,
}: {
  envelope: MusicEnvelope | null | undefined;
  /** Shared with the player: playback time at `at` (performance.now()), and whether it's running. */
  clock: { current: MusicClock };
  /** Drawing is wanted (a song is loaded, the surface is shown, motion is allowed). */
  live: boolean;
  /** The song is running: the field moves. */
  playing: boolean;
  color: string;
  /** The surface behind the field: each ridge is filled with it, so it hides the ones behind. */
  ground: string;
  height: number;
}) {
  const [width, setWidth] = useState(0);
  const vector = useRef<HostElement | null>(null);
  const envelopeRef = useRef(envelope);
  envelopeRef.current = envelope;

  useEffect(() => {
    if (width === 0) return;
    const spacing = (height * 0.6) / LINES;
    const amp = spacing * 9;
    const bottom = height - 6;
    let frame = 0;
    // Loops while the song should be playing and is seen; the engine's clock decides whether time
    // advances (it holds still while the player loads or buffers).
    const looping = live && playing;
    const draw = () => {
      const c = clock.current;
      const t = looping && c.playing ? c.time + (performance.now() - c.at) / 1000 : c.time;
      const still = envelopeRef.current === undefined;
      const head = t / ROW_S;
      const newest = Math.floor(head);
      const frac = still ? 0 : head - newest;
      const paths: VectorPath[] = [];
      for (let k = LINES - 1; k >= 0; k -= 1) {
        const row = newest - k;
        const at = row * ROW_S;
        const energy = envelopeRef.current ? energyAt(envelopeRef.current, at) : breathingAt(at);
        const baseline = bottom - (k + frac) * spacing;
        // Front ridges are strongest; the field thins toward the back, the newest fades in and the oldest out.
        const depth = 1 - k / LINES;
        let opacity = (still ? 0.5 : 1) * (0.1 + 0.9 * depth * depth);
        if (k === 0) opacity *= Math.min(1, frac * 2.5 + (still ? 1 : 0));
        if (k === LINES - 1) opacity *= 1 - frac;
        if (opacity <= 0.01) continue;
        const d = ridge(row, energy, width, baseline, amp, still);
        paths.push({ d: `${d}L${width} ${height}L0 ${height}Z`, fill: ground });
        paths.push({ d, stroke: color, strokeWidth: k < 3 ? 1.4 : 1, opacity, cap: "round" });
      }
      vector.current?.set({ paths });
      if (looping) frame = requestAnimationFrame(draw);
    };
    draw();
    return () => cancelAnimationFrame(frame);
  }, [clock, color, ground, height, live, playing, width, envelope]);

  return (
    <box w="full" h={height} clip={0} inert onSize={(r) => setWidth(Math.round(r.w))}>
      {width > 0 ? <vector ref={vector} w={width} h={height} viewBox={[width, height]} /> : null}
    </box>
  );
});
