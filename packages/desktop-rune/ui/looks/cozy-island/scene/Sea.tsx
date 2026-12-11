import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { HostElement } from "../../../../host/reconciler";
import { FISH, GROUND_H, RIPPLE, fishPaths, ripplePaths, wavePaths } from "./art";
import { useIsland, useLater } from "./island";
import { between, spreadLoop } from "./motion";

const SEGMENT = 52;
const RING = spreadLoop(0.95);

type Swimmer = { x: number; lane: number; dir: 1 | -1; speed: number; phase: number };

/** The water's edge lapping at the sand, fish passing under it, and rings where it is touched. */
export function Sea() {
  const { s, w, top, onTick } = useIsland();
  const wave = useRef<HostElement | null>(null);
  const fishEls = useRef<(HostElement | null)[]>([]);
  const later = useLater();
  const sea = useRef({ phase: 0, frame: 0, startled: 0, w, s });
  sea.current.w = w;
  sea.current.s = s;
  const swimmers = useRef<Swimmer[]>([
    { x: 240, lane: 0.3, dir: 1, speed: 15, phase: 0 },
    { x: 900, lane: 0.72, dir: -1, speed: 11, phase: 2 },
    { x: 560, lane: 0.5, dir: -1, speed: 19, phase: 4 },
  ]);
  const [rings, setRings] = useState<{ id: number; x: number; y: number }[]>([]);

  const paint = () => wave.current?.set({ paths: wavePaths(sea.current.s, sea.current.w, sea.current.phase, 4 * Math.sin(sea.current.phase * 1.3)) });

  useLayoutEffect(paint, [s, w]);
  useLayoutEffect(
    () =>
      onTick((now, dt, resting) => {
        const state = sea.current;
        state.phase += dt * 0.42;
        state.frame++;
        if (resting || state.frame % 3 === 0) paint();
        const hurry = now < state.startled ? 5 : 1;
        swimmers.current.forEach((fish, i) => {
          fish.phase += dt * 2.4 * hurry;
          fish.x += fish.dir * fish.speed * hurry * dt;
          if (fish.x > state.w + 70) fish.x = -70;
          if (fish.x < -70) fish.x = state.w + 70;
          fishEls.current[i]?.set({ x: Math.round(fish.x * 2) / 2, y: Math.sin(fish.phase) * 1.6 });
        });
      }),
    [onTick],
  );

  const fishArt = useMemo(() => [fishPaths(s, false), fishPaths(s, true)], [s]);
  const ripple = useMemo(() => ripplePaths(s), [s]);
  const segments = Math.ceil(w / SEGMENT);

  const touch = (i: number) => {
    const id = Math.random();
    const x = i * SEGMENT + between(10, SEGMENT - 10);
    const y = top + between(326, 344);
    setRings((now) => [...now.slice(-4), { id, x, y }]);
    later(() => setRings((now) => now.filter((ring) => ring.id !== id)), 1000);
    sea.current.startled = performance.now() + 1300;
  };

  return (
    <>
      <vector ref={wave} absolute={{ left: 0, top }} w={w} h={GROUND_H} viewBox={[w, GROUND_H]} paths={wavePaths(s, w, sea.current.phase, 0)} inert enter="none" />
      {swimmers.current.map((fish, i) => (
        <vector
          key={i}
          ref={(el) => {
            fishEls.current[i] = el as HostElement | null;
          }}
          absolute={{ left: 0, top: top + 320 + fish.lane * 16 }}
          x={fish.x}
          w={FISH.w * (0.8 + fish.lane * 0.3)}
          h={FISH.h * (0.8 + fish.lane * 0.3)}
          viewBox={[FISH.w, FISH.h]}
          paths={fishArt[fish.dir > 0 ? 1 : 0]}
          inert
        />
      ))}
      {Array.from({ length: segments }, (_, i) => (
        <box key={i} id={`island-water-${i}`} noLook absolute={{ left: i * SEGMENT, top: top + 300 }} w={SEGMENT} h={GROUND_H - 300} onPress={() => touch(i)} />
      ))}
      {rings.map((ring) => (
        <vector key={ring.id} absolute={{ left: ring.x - RIPPLE.w / 2, top: ring.y - RIPPLE.h / 2 }} w={RIPPLE.w} h={RIPPLE.h} viewBox={[RIPPLE.w, RIPPLE.h]} paths={ripple} loop={RING} enter="none" exit="none" inert />
      ))}
    </>
  );
}
