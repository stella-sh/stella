import { useLayoutEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import type { HostElement } from "../../../../host/reconciler";
import type { Loop } from "../../../rune";
import { driftColors } from "../palette";
import { BALLOON, BUTTERFLY, DRIFT, FLOWER, GIFT, SURPRISE, SURPRISES, TREE, balloonSvg, butterflyPaths, driftPaths, giftSvg, surpriseSvg, type Surprise } from "./art";
import { standing, useIsland, useIslandTick, useLater, type Plan } from "./island";
import { BOUNCY, between, clamp, dropLoop, pick, spreadLoop } from "./motion";

type Flyer = { x: number; y: number; vx: number; vy: number; tx: number; ty: number; mode: "fly" | "rest" | "flee"; until: number; phase: number; flower: number };

const TOUCH = { w: 46, h: 40 };

/** Butterflies wandering from flower to flower; pressed, one darts away and comes back later. */
function Butterflies({ where }: { where: Plan }) {
  const { s, w, top, sparkle } = useIsland();
  const count = where.mid ? 3 : 2;
  const perches = useMemo(() => where.flowers.map((flower) => ({ x: flower.x, y: flower.y - FLOWER.h * flower.scale * 0.8 })), [where]);
  const flyers = useRef<Flyer[]>([]);
  const outer = useRef<(HostElement | null)[]>([]);
  const inner = useRef<(HostElement | null)[]>([]);
  const body = s.night ? "#2A2440" : "#6B4E37";

  if (flyers.current.length === 0) {
    flyers.current = Array.from({ length: 3 }, (_, i) => {
      const perch = perches[(i * 3) % perches.length]!;
      return { x: perch.x, y: perch.y, vx: 0, vy: 0, tx: perch.x, ty: perch.y, mode: "rest" as const, until: performance.now() + 1200 + i * 2600, phase: i * 2, flower: (i * 3) % perches.length };
    });
  }

  // A window that changed size moved the flowers: whoever sat on one sits on it still.
  useLayoutEffect(() => {
    for (const flyer of flyers.current) {
      if (flyer.flower < 0) continue;
      const perch = perches[flyer.flower % perches.length]!;
      flyer.tx = perch.x;
      flyer.ty = perch.y;
      if (flyer.mode === "rest") {
        flyer.x = perch.x;
        flyer.y = perch.y;
      }
    }
  }, [perches]);

  const head = (flyer: Flyer, toFlower: boolean) => {
    const taken = new Set(flyers.current.map((other) => other.flower));
    const free = perches.map((_, i) => i).filter((i) => !taken.has(i));
    if (toFlower && free.length > 0) {
      flyer.flower = pick(free);
      flyer.tx = perches[flyer.flower]!.x;
      flyer.ty = perches[flyer.flower]!.y;
    } else {
      flyer.flower = -1;
      flyer.tx = between(30, w - 30);
      flyer.ty = top + between(-150, 170);
    }
    flyer.mode = "fly";
  };

  useIslandTick((now, dt, resting) => {
    flyers.current.slice(0, count).forEach((flyer, i) => {
      let open: number;
      if (flyer.mode === "rest") {
        flyer.phase += dt * 1.7;
        open = 0.5 + 0.5 * Math.sin(flyer.phase);
        if (!resting && now > flyer.until) head(flyer, Math.random() < 0.6);
      } else {
        if (flyer.mode === "flee" && now > flyer.until) head(flyer, true);
        if (resting && flyer.mode === "fly" && flyer.flower < 0) head(flyer, true);
        const dx = flyer.tx - flyer.x;
        const dy = flyer.ty - flyer.y;
        const far = Math.max(0.001, Math.hypot(dx, dy));
        if (flyer.mode === "fly") {
          const want = Math.min(58, far * 1.6 + 14);
          flyer.vx += ((dx / far) * want - flyer.vx) * Math.min(1, dt * 2.4);
          flyer.vy += ((dy / far) * want - flyer.vy) * Math.min(1, dt * 2.4);
          flyer.phase += dt * 16;
          const drift = Math.sin(flyer.phase * 0.19 + i * 2) * Math.min(30, far * 0.5);
          flyer.x += (flyer.vx + (-dy / far) * drift) * dt;
          flyer.y += (flyer.vy + (dx / far) * drift) * dt;
          if (far < 5) {
            flyer.mode = "rest";
            flyer.x = flyer.tx;
            flyer.y = flyer.ty;
            flyer.vx = flyer.vy = 0;
            flyer.until = now + (flyer.flower < 0 ? 0 : between(3500, 9000));
          }
        } else {
          flyer.vx *= 1 - Math.min(1, dt * 0.8);
          flyer.vy *= 1 - Math.min(1, dt * 0.8);
          flyer.x += flyer.vx * dt;
          flyer.y += flyer.vy * dt;
          flyer.phase += dt * 30;
        }
        open = 0.5 + 0.5 * Math.cos(flyer.phase);
      }
      outer.current[i]?.set({ x: Math.round((flyer.x - TOUCH.w / 2) * 2) / 2, y: Math.round((flyer.y - TOUCH.h / 2) * 2) / 2 });
      inner.current[i]?.set({ paths: butterflyPaths(s.wings[i % s.wings.length]!, body, open), rotate: clamp(flyer.vx / 220, -0.45, 0.45) });
    });
  });

  return (
    <>
      {flyers.current.slice(0, count).map((flyer, i) => (
        <box
          key={i}
          id={`island-butterfly-${i}`}
          noLook
          ref={(el) => {
            outer.current[i] = el as HostElement | null;
          }}
          absolute={{ left: 0, top: 0 }}
          x={flyer.x - TOUCH.w / 2}
          y={flyer.y - TOUCH.h / 2}
          w={TOUCH.w}
          h={TOUCH.h}
          center
          onPress={() => {
            const side = Math.random() < 0.5 ? -1 : 1;
            flyer.mode = "flee";
            flyer.flower = -1;
            flyer.vx = side * between(170, 260);
            flyer.vy = -between(190, 280);
            flyer.until = performance.now() + 1500;
            sparkle(flyer.x, flyer.y, 4, s.wings[i % s.wings.length]![0]);
          }}
        >
          <vector
            ref={(el) => {
              inner.current[i] = el as HostElement | null;
            }}
            w={BUTTERFLY.w}
            h={BUTTERFLY.h}
            viewBox={[BUTTERFLY.w, BUTTERFLY.h]}
            paths={butterflyPaths(s.wings[i % s.wings.length]!, body, 0.6)}
            inert
          />
        </box>
      ))}
    </>
  );
}

type Glow = { hx: number; hy: number; a: number; b: number; p: number; q: number; kx: number; ky: number };

const FIREFLY = 26;

/** The evening's fireflies, drifting over the lawn; pressed, they scatter. */
function Fireflies({ where }: { where: Plan }) {
  const { s, w, h, sparkle } = useIsland();
  const count = where.wide ? 8 : where.mid ? 6 : 4;
  const glows = useMemo<Glow[]>(
    () =>
      Array.from({ length: count }, (_, i) => {
        const left = i % 2 === 0;
        const x = left ? between(30, Math.min(330, w * 0.3)) : w - between(30, Math.min(330, w * 0.3));
        return { hx: x, hy: standing(w, h, x, between(0.05, 0.8)).y - between(20, 90), a: between(0.25, 0.5), b: between(0.3, 0.6), p: between(0, 6), q: between(0, 6), kx: 0, ky: 0 };
      }),
    [count, w, h],
  );
  const els = useRef<(HostElement | null)[]>([]);
  const clock = useRef(0);
  const place = (glow: Glow, time: number) => ({ x: glow.hx + Math.sin(time * glow.a + glow.p) * 34 + glow.kx, y: glow.hy + Math.cos(time * glow.b + glow.q) * 20 + glow.ky });

  useIslandTick((_now, dt) => {
    clock.current += dt;
    glows.forEach((glow, i) => {
      glow.kx *= 1 - Math.min(1, dt * 0.9);
      glow.ky *= 1 - Math.min(1, dt * 0.9);
      const at = place(glow, clock.current);
      els.current[i]?.set({ x: Math.round(at.x - FIREFLY / 2), y: Math.round(at.y - FIREFLY / 2), opacity: 0.25 + 0.75 * (0.5 + 0.5 * Math.sin(clock.current * (0.9 + glow.a) + glow.q)) });
    });
  });

  return (
    <>
      {glows.map((glow, i) => {
        const at = place(glow, clock.current);
        return (
          <box
            key={i}
            id={`island-firefly-${i}`}
            noLook
            ref={(el) => {
              els.current[i] = el as HostElement | null;
            }}
            absolute={{ left: 0, top: 0 }}
            x={at.x - FIREFLY / 2}
            y={at.y - FIREFLY / 2}
            w={FIREFLY}
            h={FIREFLY}
            radius={FIREFLY / 2}
            radial={{ radius: FIREFLY / 2, stops: [[0, "#F4FFB0cc"], [0.3, "#E8FF8A55"], [1, "#E8FF8A00"]] }}
            center
            onPress={() => {
              const here = place(glow, clock.current);
              for (const other of glows) {
                const there = place(other, clock.current);
                const away = Math.atan2(there.y - here.y, there.x - here.x) + (other === glow ? between(0, 6) : 0);
                const push = other === glow ? 90 : clamp(9000 / Math.max(40, Math.hypot(there.x - here.x, there.y - here.y)), 0, 80);
                other.kx += Math.cos(away) * push;
                other.ky += Math.sin(away) * push - 10;
              }
              sparkle(here.x, here.y, 5, "#F4FFB0");
            }}
          >
            <box w={4} h={4} radius={2} fill="#FBFFD6" noLook inert />
          </box>
        );
      })}
      <box w={0} h={0} absolute={{ left: 0, top: 0 }} inert opacity={s.night ? 1 : 0} />
    </>
  );
}

type Mote = { on: boolean; x: number; y: number; vy: number; turn: number; spin: number; phase: number; ground: number; fade: number; color: number };

const MOTES = 8;

/** What the season lets fall: blossom, leaves or snow, a few at a time. */
function Drift({ where, shedders }: { where: Plan; shedders: MutableRefObject<((x: number, y: number, count: number) => void) | null> }) {
  const { s, season, w, h } = useIsland();
  const colors = useMemo(() => driftColors(season, s), [season, s]);
  const art = useMemo(() => colors.map((color) => driftPaths(color, season)), [colors, season]);
  const motes = useRef<Mote[]>(Array.from({ length: MOTES }, () => ({ on: false, x: 0, y: 0, vy: 0, turn: 0, spin: 0, phase: 0, ground: 0, fade: 1, color: 0 })));
  const els = useRef<(HostElement | null)[]>([]);
  const wait = useRef(2.5);
  const snow = season === "winter";

  const release = (x: number, y: number) => {
    const mote = motes.current.find((one) => !one.on);
    if (!mote) return;
    mote.on = true;
    mote.x = x;
    mote.y = y;
    mote.vy = snow ? between(22, 34) : between(34, 52);
    mote.turn = between(0, 6);
    mote.spin = snow ? 0 : between(-2.2, 2.2);
    mote.phase = between(0, 6);
    mote.fade = 1;
    mote.color = Math.floor(Math.random() * colors.length);
    mote.ground = Math.max(y + 30, standing(w, h, clamp(x, 0, w), between(0.08, 0.96)).y - 6);
    const index = motes.current.indexOf(mote);
    els.current[index]?.set({ paths: art[mote.color], opacity: 1 });
  };
  shedders.current = (x, y, count) => {
    for (let i = 0; i < count; i++) release(x + between(-50, 50), y + between(-24, 24));
  };

  useIslandTick((_now, dt, resting) => {
    if (!resting) {
      wait.current -= dt;
      if (wait.current <= 0) {
        wait.current = snow ? between(0.7, 1.6) : season === "spring" ? between(2.4, 4.5) : between(4, 8);
        if (snow || season === "spring") release(between(0, w), -12);
        else {
          const tree = Math.random() < 0.5 ? where.treeL : where.treeR;
          release(tree.x + between(-60, 60) * tree.scale, tree.y - TREE.h * tree.scale * between(0.45, 0.8));
        }
      }
    }
    motes.current.forEach((mote, i) => {
      if (!mote.on) return;
      if (mote.y < mote.ground) {
        mote.phase += dt * (snow ? 1.3 : 2.1);
        mote.y += mote.vy * dt;
        mote.x += Math.sin(mote.phase) * (snow ? 10 : 22) * dt;
        mote.turn += mote.spin * dt;
      } else {
        mote.fade -= dt * 0.55;
        if (mote.fade <= 0) mote.on = false;
      }
      els.current[i]?.set({ x: Math.round(mote.x * 2) / 2, y: Math.round(mote.y * 2) / 2, rotate: mote.turn, opacity: mote.on ? Math.min(1, mote.fade * 1.6) : 0 });
    });
  });

  return (
    <>
      {motes.current.map((mote, i) => (
        <vector
          key={i}
          ref={(el) => {
            els.current[i] = el as HostElement | null;
          }}
          absolute={{ left: -DRIFT.w / 2, top: -DRIFT.h / 2 }}
          x={mote.x}
          y={mote.y}
          w={DRIFT.w}
          h={DRIFT.h}
          viewBox={[DRIFT.w, DRIFT.h]}
          paths={art[mote.color % art.length]}
          opacity={mote.on ? 1 : 0}
          inert
        />
      ))}
    </>
  );
}

type Ride = { id: number; color: string; dir: 1 | -1; kind: Surprise };
type Present = { id: number; x: number; y: number; drop: Loop; fall: number; kind: Surprise; open: boolean };

const POP = spreadLoop(0.4, 0.5);

/** Now and then a present drifts over on a balloon. Pop the balloon and it drops, bounces and opens. */
function BalloonRide() {
  const { s, w, h, top, sparkle } = useIsland();
  const [ride, setRide] = useState<Ride | null>(null);
  const [present, setPresent] = useState<Present | null>(null);
  const [pop, setPop] = useState<{ id: number; x: number; y: number; color: string } | null>(null);
  const carrier = useRef<HostElement | null>(null);
  const flight = useRef({ x: 0, y: 0, base: 0, time: 0, wait: 3.3 });
  const later = useLater();
  const closed = useMemo(() => giftSvg(s, false), [s]);
  const opened = useMemo(() => giftSvg(s, true), [s]);

  useIslandTick((_now, dt, resting) => {
    const state = flight.current;
    if (!ride) {
      if (present) return;
      state.wait -= dt * (resting ? 0.5 : 1);
      if (state.wait > 0) return;
      const dir = Math.random() < 0.5 ? 1 : -1;
      state.x = dir > 0 ? -BALLOON.w - 10 : w + 10;
      state.base = resting ? top - BALLOON.h + between(-30, 20) : between(96, Math.max(120, Math.min(300, top - 170)));
      state.y = state.base;
      state.time = 0;
      state.wait = between(46, 84);
      setRide({ id: Date.now(), color: pick(s.balloon), dir, kind: pick(SURPRISES) });
      return;
    }
    state.time += dt;
    state.x += ride.dir * (resting ? 14 : 26) * dt;
    state.y = state.base + Math.sin(state.time * 1.15) * 9;
    carrier.current?.set({ x: Math.round(state.x * 2) / 2, y: Math.round(state.y * 2) / 2, rotate: Math.sin(state.time * 0.8) * 0.07 });
    if (state.x < -BALLOON.w - 30 || state.x > w + 30) setRide(null);
  });

  const burst = () => {
    if (!ride) return;
    const state = flight.current;
    const id = ride.id;
    const x = state.x + (BALLOON.w - GIFT.w) / 2;
    const y = state.y + BALLOON.h - 6;
    const ground = standing(w, h, clamp(x + GIFT.w / 2, 10, w - 10), between(0.2, 0.75)).y - GIFT.h + 4;
    const fall = Math.max(40, ground - y);
    sparkle(state.x + BALLOON.w / 2, state.y + 36, 7, ride.color);
    setPop({ id, x: state.x + BALLOON.w / 2, y: state.y + 36, color: ride.color });
    setPresent({ id, x, y, drop: dropLoop(fall, clamp(0.55 + fall / 700, 0.7, 1.3)), fall, kind: ride.kind, open: false });
    setRide(null);
    const landed = clamp(0.55 + fall / 700, 0.7, 1.3) * 1000 + 180;
    later(() => setPop((now) => (now?.id === id ? null : now)), 450);
    later(() => {
      setPresent((now) => (now?.id === id ? { ...now, open: true } : now));
      sparkle(x + GIFT.w / 2, y + fall - 4, 7);
    }, landed);
    later(() => setPresent((now) => (now?.id === id ? null : now)), landed + 5200);
  };

  return (
    <>
      {ride ? (
        <box key={`ride-${ride.id}`} id="island-balloon" noLook ref={carrier} absolute={{ left: 0, top: 0 }} x={flight.current.x} y={flight.current.y} w={BALLOON.w} h={BALLOON.h + GIFT.h - 8} origin={[0.5, 0.2]} onPress={burst} exit={{ scale: 1.25, opacity: 0, dur: 0.1 }}>
          <vector absolute={{ left: 0, top: 0 }} w={BALLOON.w} h={BALLOON.h} svg={balloonSvg(ride.color)} inert />
          <vector absolute={{ left: (BALLOON.w - GIFT.w) / 2, top: BALLOON.h - 6 }} w={GIFT.w} h={GIFT.h} svg={closed} inert />
        </box>
      ) : null}
      {pop ? (
        <vector key={`pop-${pop.id}`} absolute={{ left: pop.x - 40, top: pop.y - 40 }} w={80} h={80} viewBox={[80, 80]} paths={[{ d: "M6 40a34 34 0 1 0 68 0a34 34 0 1 0-68 0Z", stroke: pop.color, strokeWidth: 4 }]} loop={POP} enter="none" exit="none" inert />
      ) : null}
      {present ? (
        <box key={`present-${present.id}`} id="island-present" noLook absolute={{ left: present.x, top: present.y }} w={GIFT.w} h={GIFT.h} loop={present.drop} enter="none" exit="fade" inert>
          <vector absolute={{ left: 0, top: 0 }} w={GIFT.w} h={GIFT.h} svg={present.open ? opened : closed} inert />
          {present.open ? (
            <vector absolute={{ left: (GIFT.w - SURPRISE.w) / 2, top: -SURPRISE.h + 8 }} w={SURPRISE.w} h={SURPRISE.h} svg={surpriseSvg(s, present.kind)} enter={{ y: 22, scale: 0.2, dur: 0.6, bounce: 0.6 }} motion={BOUNCY} inert />
          ) : null}
        </box>
      ) : null}
    </>
  );
}

/** Everything on the island that moves by itself. */
export function Life({ where, shedders }: { where: Plan; shedders: MutableRefObject<((x: number, y: number, count: number) => void) | null> }) {
  const { s } = useIsland();
  return (
    <>
      <Drift where={where} shedders={shedders} />
      {s.night ? <Fireflies where={where} /> : <Butterflies where={where} />}
      <BalloonRide />
    </>
  );
}
