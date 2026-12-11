import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { HostElement } from "../../../../host/reconciler";
import type { Loop } from "../../../rune";
import { useTokens } from "../../../theme";
import { useSceneEvery, useSceneIdle, useSceneTick } from "../../seams";
import { SCENE, seasonOf, type Scene } from "../palette";
import {
  CLOUD, FLAG, FLOWER, FRUIT, FRUIT_SPOTS, GROUND_H, LANTERN, MAILBOX, ORB, PINE, SIGN, SPARKLE, TREE,
  cloudSvg, flagSvg, flowerSvg, fruitSvg, groundPaths, lanternSvg, mailboxSvg, orbSvg, pineSvg, signSvg, sparklePaths, starPaths, treeSvg,
} from "./art";
import { IslandContext, plan, useIsland, useIslandTick, useLater, type Island, type Spot, type Ticker } from "./island";
import { Life } from "./Life";
import { BOUNCY, between, dropLoop, flingLoop, poke, shake } from "./motion";
import { Sea } from "./Sea";

const FILL = { left: 0, top: 0, right: 0, bottom: 0 };

type Burst = { id: number; x: number; y: number; color: string; flings: Loop[] };

/** Sparkles thrown out from a point, each played once and then gone. */
const Bursts = memo(function Bursts({ bursts }: { bursts: Burst[] }) {
  return (
    <>
      {bursts.map((burst) =>
        burst.flings.map((loop, i) => (
          <vector key={`${burst.id}-${i}`} absolute={{ left: burst.x - SPARKLE.w / 2, top: burst.y - SPARKLE.h / 2 }} w={SPARKLE.w} h={SPARKLE.h} viewBox={[SPARKLE.w, SPARKLE.h]} paths={sparklePaths(i % 3 === 0 ? "#FFFFFF" : burst.color)} loop={loop} enter="none" exit="none" inert />
        )),
      )}
    </>
  );
});

const Ground = memo(function Ground({ s, w, top }: { s: Scene; w: number; top: number }) {
  const { season } = useIsland();
  const paths = useMemo(() => groundPaths(s, w, season), [s, w, season]);
  return <vector id="island-ground" absolute={{ left: 0, top }} w={w} h={GROUND_H} viewBox={[w, GROUND_H]} paths={paths} cache inert enter="none" />;
});

/** The sun or the moon, the stars, and the clouds going by. */
function Sky() {
  const { s, w, h, sparkle } = useIsland();
  const orb = useRef<HostElement | null>(null);
  const turn = useRef(0);
  const scale = w >= 980 ? 1 : 0.74;
  const ox = w - (w >= 980 ? 196 : 92);
  const oy = w >= 980 ? 118 : 104;
  const stars = useMemo(() => (s.night ? starPaths(w, Math.max(200, h - GROUND_H + 60)) : null), [s.night, w, h]);
  const [streak, setStreak] = useState<{ id: number; x: number; y: number } | null>(null);
  const later = useLater();
  const shoot = useCallback(() => {
    const id = Date.now();
    setStreak({ id, x: between(w * 0.3, w * 0.8), y: between(60, 200) });
    later(() => setStreak((now) => (now?.id === id ? null : now)), 1100);
  }, [w, later]);

  const wait = useRef(between(9, 16));
  useIslandTick((_now, dt, resting) => {
    if (!s.night || resting) return;
    wait.current -= dt;
    if (wait.current > 0) return;
    wait.current = between(24, 50);
    shoot();
  });

  return (
    <>
      {stars ? <vector absolute={{ left: 0, top: 0 }} w={w} h={Math.max(200, h - GROUND_H + 60)} viewBox={[w, Math.max(200, h - GROUND_H + 60)]} paths={stars} cache inert /> : null}
      <box
        id="island-orb"
        noLook
        absolute={{ left: ox - (ORB.w * scale) / 2, top: oy - (ORB.h * scale) / 2 }}
        w={ORB.w * scale}
        h={ORB.h * scale}
        onPress={() => {
          if (s.night) {
            poke(orb, { scale: 0.92 });
            shoot();
          } else {
            turn.current += (Math.PI * 2) / 10;
            orb.current?.set({ rotate: turn.current });
          }
          sparkle(ox, oy, 6);
        }}
      >
        <vector ref={orb} w={ORB.w * scale} h={ORB.h * scale} svg={orbSvg(s)} motion={BOUNCY} inert />
      </box>
      {streak ? (
        <vector
          key={streak.id}
          absolute={{ left: streak.x, top: streak.y }}
          w={150}
          h={60}
          viewBox={[150, 60]}
          paths={[{ d: "M2 58L150 2L148 0Z", fill: "#FFF6DC", opacity: 0.85 }, { d: "M0 60a3 3 0 1 0 0.010 0Z", fill: "#FFFFFF" }]}
          loop={{ kind: "sequence", period: 0.95, times: 1, ease: "easeIn", frames: [{ at: 0, x: 120, y: -48, opacity: 0 }, { at: 0.25, x: 60, y: -24, opacity: 1 }, { at: 1, x: -260, y: 104, opacity: 0 }] }}
          enter="none"
          exit="none"
          inert
        />
      ) : null}
      <Clouds />
    </>
  );
}

type CloudState = { x: number; y: number; speed: number; scale: number; variant: number };

function Clouds() {
  const { s, w, h, onTick } = useIsland();
  const count = w >= 980 ? 4 : 3;
  const clouds = useRef<CloudState[]>([]);
  if (clouds.current.length === 0) {
    clouds.current = Array.from({ length: 4 }, (_, i) => ({ x: ((i + 0.35) / 4) * 1500 - 80, y: 78 + ((i * 97) % 190), speed: 7 + ((i * 5) % 7), scale: 0.62 + ((i * 3) % 4) * 0.16, variant: i }));
  }
  const outer = useRef<(HostElement | null)[]>([]);
  const inner = useRef<(HostElement | null)[]>([]);
  const wind = useRef(1);
  const size = useRef({ w, h });
  size.current = { w, h };
  useLayoutEffect(
    () =>
      onTick((_now, dt, resting) => {
        wind.current += ((resting ? 0 : 1) - wind.current) * Math.min(1, dt * 1.2);
        if (wind.current < 0.03) return;
        clouds.current.forEach((cloud, i) => {
          cloud.x += cloud.speed * wind.current * dt;
          if (cloud.x > size.current.w + 30) cloud.x = -CLOUD.w * cloud.scale - 20;
          outer.current[i]?.set({ x: Math.round(cloud.x * 2) / 2 });
        });
      }),
    [onTick],
  );
  const svgs = useMemo(() => [cloudSvg(s, 0), cloudSvg(s, 1)], [s]);
  return (
    <>
      {clouds.current.slice(0, count).map((cloud, i) => (
        <box
          key={i}
          id={`island-cloud-${i}`}
          noLook
          ref={(el) => {
            outer.current[i] = el as HostElement | null;
          }}
          absolute={{ left: 0, top: Math.min(cloud.y, Math.max(70, h - GROUND_H - 60)) }}
          x={cloud.x}
          w={CLOUD.w * cloud.scale}
          h={CLOUD.h * cloud.scale}
          opacity={s.night ? 0.8 : 0.96}
          onPress={() => poke({ get current() { return inner.current[i] ?? null; } }, { scale: 0.88 })}
        >
          <vector
            ref={(el) => {
              inner.current[i] = el as HostElement | null;
            }}
            w={CLOUD.w * cloud.scale}
            h={CLOUD.h * cloud.scale}
            svg={svgs[cloud.variant % 2]}
            motion={BOUNCY}
            inert
          />
        </box>
      ))}
    </>
  );
}

function Tree({ id, spot, variant, fruit }: { id: string; spot: Spot; variant: 0 | 1; fruit: boolean }) {
  const { s, season, sparkle, shed } = useIsland();
  const sway = useRef<HostElement | null>(null);
  const later = useLater();
  const [hung, setHung] = useState<("on" | "fallen" | "gone")[]>(() => (fruit ? ["on", "on", "on"] : []));
  const svg = useMemo(() => treeSvg(s, season, variant), [s, season, variant]);
  const berry = useMemo(() => fruitSvg(s), [s]);
  const w = TREE.w * spot.scale;
  const h = TREE.h * spot.scale;
  const drops = useMemo(() => FRUIT_SPOTS.map(([, y], i) => dropLoop((TREE.h * TREE.origin[1] - y - FRUIT.h + 6) * spot.scale, 0.9, (i - 1) * 0.5)), [spot.scale]);

  const press = () => {
    shake(sway, 0.075);
    sparkle(spot.x, spot.y - h * 0.62, 5);
    const next = hung.indexOf("on");
    if (next < 0) {
      shed(spot.x, spot.y - h * 0.6, 3);
      return;
    }
    const put = (state: "on" | "fallen" | "gone") => setHung((now) => now.map((was, i) => (i === next ? state : was)));
    put("fallen");
    later(() => put("gone"), 6500);
    later(() => put("on"), 11000);
  };

  return (
    <box id={id} noLook absolute={{ left: spot.x - w * TREE.origin[0], top: spot.y - h * TREE.origin[1] }} w={w} h={h} onPress={press}>
      <box ref={sway} w={w} h={h} origin={TREE.origin} motion={BOUNCY}>
        <vector absolute={{ left: 0, top: 0 }} w={w} h={h} svg={svg} inert />
        {hung.map((state, i) =>
          state === "gone" ? null : (
            <vector
              key={i}
              absolute={{ left: (FRUIT_SPOTS[i]![0] - FRUIT.w / 2) * spot.scale, top: (FRUIT_SPOTS[i]![1] - 6) * spot.scale }}
              w={FRUIT.w * spot.scale}
              h={FRUIT.h * spot.scale}
              svg={berry}
              loop={state === "fallen" ? drops[i] : undefined}
              enter={{ scale: 0, dur: 0.6, bounce: 0.55 }}
              exit="fade"
              inert
            />
          ),
        )}
      </box>
    </box>
  );
}

function Pine({ spot }: { spot: Spot }) {
  const { s, season, shed } = useIsland();
  const sway = useRef<HostElement | null>(null);
  const svg = useMemo(() => pineSvg(s, season), [s, season]);
  const w = PINE.w * spot.scale;
  const h = PINE.h * spot.scale;
  return (
    <box noLook absolute={{ left: spot.x - w * PINE.origin[0], top: spot.y - h * PINE.origin[1] }} w={w} h={h} onPress={() => {
      shake(sway, 0.06);
      shed(spot.x, spot.y - h * 0.6, 2);
    }}>
      <vector ref={sway} w={w} h={h} svg={svg} origin={PINE.origin} motion={BOUNCY} inert />
    </box>
  );
}

function Mailbox({ spot }: { spot: Spot }) {
  const { s, season, sparkle } = useIsland();
  const body = useRef<HostElement | null>(null);
  const later = useLater();
  const [up, setUp] = useState(false);
  const [letter, setLetter] = useState(0);
  const svg = useMemo(() => mailboxSvg(s, season), [s, season]);
  const flag = useMemo(() => flagSvg(s), [s]);
  const k = spot.scale;
  const w = MAILBOX.w * k;
  const h = MAILBOX.h * k;
  return (
    <box
      id="island-mailbox"
      noLook
      absolute={{ left: spot.x - w / 2, top: spot.y - h * 0.95 }}
      w={w}
      h={h}
      onPress={() => {
        poke(body, { scale: 0.9 });
        setUp((was) => {
          if (!was) {
            sparkle(spot.x + 22 * k, spot.y - h * 0.72, 4);
            const id = Date.now();
            setLetter(id);
            later(() => setLetter((now) => (now === id ? 0 : now)), 1700);
          }
          return !was;
        });
      }}
    >
      <box ref={body} w={w} h={h} origin={[0.5, 0.95]} motion={BOUNCY}>
        <vector absolute={{ left: 0, top: 0 }} w={w} h={h} svg={svg} inert />
        <vector
          absolute={{ left: (MAILBOX.flagPivot[0] - FLAG.w * FLAG.origin[0]) * k, top: (MAILBOX.flagPivot[1] - FLAG.h * FLAG.origin[1]) * k }}
          w={FLAG.w * k}
          h={FLAG.h * k}
          svg={flag}
          origin={FLAG.origin}
          rotate={up ? 0 : 1.45}
          motion={BOUNCY}
          inert
        />
      </box>
      {letter ? (
        <vector
          key={letter}
          absolute={{ left: w / 2 - 15 * k, top: -6 * k }}
          w={30 * k}
          h={22 * k}
          viewBox={[30, 22]}
          paths={[
            { d: "M3 1H27Q29 1 29 3V19Q29 21 27 21H3Q1 21 1 19V3Q1 1 3 1Z", fill: "#FFFDF4" },
            { d: "M2 3L15 13L28 3", stroke: s.woodDark, strokeWidth: 1.6, cap: "round", opacity: 0.55 },
            { d: "M15 17.5Q10.5 14.5 10.5 12Q10.5 10 12.5 10Q14.2 10 15 11.5Q15.8 10 17.5 10Q19.5 10 19.5 12Q19.5 14.5 15 17.5Z", fill: s.mail },
          ]}
          loop={{ kind: "sequence", period: 1.6, times: 1, ease: "easeOut", frames: [{ at: 0, y: 26, scale: 0.3, opacity: 0, rotate: -0.3 }, { at: 0.22, y: -12, scale: 1.08, opacity: 1, rotate: 0.1 }, { at: 0.34, y: -6, scale: 1, opacity: 1, rotate: -0.04 }, { at: 0.8, y: -12, scale: 1, opacity: 1, rotate: 0.03 }, { at: 1, y: -26, scale: 0.9, opacity: 0, rotate: 0 }] }}
          enter="none"
          exit="none"
          inert
        />
      ) : null}
    </box>
  );
}

function Sign({ spot }: { spot: Spot }) {
  const { s, season } = useIsland();
  const sway = useRef<HostElement | null>(null);
  const svg = useMemo(() => signSvg(s, season), [s, season]);
  const w = SIGN.w * spot.scale;
  const h = SIGN.h * spot.scale;
  return (
    <box id="island-sign" noLook absolute={{ left: spot.x - w / 2, top: spot.y - h * SIGN.origin[1] }} w={w} h={h} onPress={() => shake(sway, 0.16)}>
      <vector ref={sway} w={w} h={h} svg={svg} origin={SIGN.origin} motion={BOUNCY} inert />
    </box>
  );
}

function Lantern({ spot }: { spot: Spot }) {
  const { s, sparkle } = useIsland();
  const sway = useRef<HostElement | null>(null);
  const svg = useMemo(() => lanternSvg(s), [s]);
  const k = spot.scale;
  const w = LANTERN.w * k;
  const h = LANTERN.h * k;
  const left = spot.x - 18 * k;
  const top = spot.y - 126 * k;
  return (
    <>
      {s.night ? <box noLook inert absolute={{ left: left + 46 * k - 130, top: top + 40 * k - 130 }} w={260} h={260} radius={130} radial={{ radius: 130, stops: [[0, `${s.glow}5c`], [0.45, `${s.glow}26`], [1, `${s.glow}00`]] }} /> : null}
      <box id="island-lantern" noLook absolute={{ left, top }} w={w} h={h} onPress={() => {
        shake(sway, 0.12);
        sparkle(left + 46 * k, top + 40 * k, 4, s.glow);
      }}>
        <vector ref={sway} w={w} h={h} svg={svg} origin={[18 / LANTERN.w, 0.95]} motion={BOUNCY} inert />
      </box>
    </>
  );
}

function Flower({ id, spot, color, kind }: { id: string; spot: Spot; color: number; kind: number }) {
  const { s, sparkle } = useIsland();
  const sway = useRef<HostElement | null>(null);
  const petal = s.petals[color % s.petals.length]!;
  const svg = useMemo(() => flowerSvg(s, petal, kind), [s, petal, kind]);
  const w = FLOWER.w * spot.scale;
  const h = FLOWER.h * spot.scale;
  return (
    <box id={id} noLook absolute={{ left: spot.x - w / 2, top: spot.y - h * FLOWER.origin[1] }} w={w} h={h} onPress={() => {
      shake(sway, 0.34);
      sparkle(spot.x, spot.y - h * 0.72, 3, petal);
    }}>
      <vector ref={sway} w={w} h={h} svg={svg} origin={FLOWER.origin} motion={BOUNCY} inert />
    </box>
  );
}

const NAP_AFTER_MS = 10 * 60_000;

/**
 * The island behind Stella: a lawn with trees, a letterbox and flowers above a small shore, under a
 * morning or an evening sky. It is painted once and a few small things move on one slow clock;
 * left alone it settles to a sway and then to a still picture, and pressing its pieces makes them answer.
 */
export function Backdrop() {
  const t = useTokens();
  const s = t.dark ? SCENE.dark : SCENE.light;
  const [size, setSize] = useState(() => ({ w: window.innerWidth > 0 ? window.innerWidth : 1400, h: window.innerHeight > 0 ? window.innerHeight : 940 }));
  const season = useSceneEvery(30 * 60_000, () => seasonOf(new Date()));
  const [bursts, setBursts] = useState<Burst[]>([]);
  const later = useLater();
  const tickers = useRef(new Set<Ticker>());
  const shedders = useRef<((x: number, y: number, count: number) => void) | null>(null);
  const away = useSceneIdle();
  const [settled, setSettled] = useState(false);
  const [asleep, setAsleep] = useState(false);
  const calm = useRef({ away, busy: 0 });
  calm.current.away = away;
  if (!away && settled) setSettled(false);

  useSceneTick(
    (now, dt) => {
      const resting = calm.current.away;
      for (const tick of tickers.current) tick(now, dt, resting);
      if (resting && !settled && now > calm.current.busy) setSettled(true);
    },
    { fps: 30, idleFps: asleep ? 0 : settled ? 5 : 30 },
  );
  // Once the user is away, the scene keeps its full rate for a moment while what is flying lands.
  useLayoutEffect(() => {
    if (!away) return;
    calm.current.busy = performance.now() + 5000;
    const nap = setTimeout(() => setAsleep(true), NAP_AFTER_MS);
    return () => {
      clearTimeout(nap);
      setAsleep(false);
    };
  }, [away]);

  const onTick = useCallback((tick: Ticker) => {
    tickers.current.add(tick);
    return () => {
      tickers.current.delete(tick);
    };
  }, []);

  const sparkle = useCallback(
    (x: number, y: number, count = 5, color = s.sparkle) => {
      const id = Math.random();
      const turn = Math.random() * Math.PI;
      const flings = Array.from({ length: count }, (_, i) => {
        const a = turn + (i / count) * Math.PI * 2;
        const far = between(22, 40);
        return flingLoop(Math.cos(a) * far, Math.sin(a) * far - 6, between(0.55, 0.8));
      });
      setBursts((now) => [...now.slice(-5), { id, x, y, color, flings }]);
      later(() => setBursts((now) => now.filter((burst) => burst.id !== id)), 900);
    },
    [s.sparkle, later],
  );

  const shed = useCallback((x: number, y: number, count = 3) => shedders.current?.(x, y, count), []);

  const top = size.h - GROUND_H;
  const island = useMemo<Island>(() => ({ s, season, w: size.w, h: size.h, top, sparkle, shed, onTick }), [s, season, size.w, size.h, top, sparkle, shed, onTick]);
  const where = useMemo(() => plan(size.w, size.h), [size.w, size.h]);

  const standing = useMemo(() => {
    const pieces: { y: number; node: ReactNode }[] = [
      ...where.pines.map((spot, i) => ({ y: spot.y, node: <Pine key={`pine-${i}`} spot={spot} /> })),
      { y: where.treeL.y, node: <Tree key="tree-left" id="island-tree-left" spot={where.treeL} variant={0} fruit={false} /> },
      { y: where.treeR.y, node: <Tree key="tree-right" id="island-tree-right" spot={where.treeR} variant={1} fruit /> },
      { y: where.mailbox.y, node: <Mailbox key="mailbox" spot={where.mailbox} /> },
      ...(where.sign ? [{ y: where.sign.y, node: <Sign key="sign" spot={where.sign} /> }] : []),
      ...(where.lantern ? [{ y: where.lantern.y, node: <Lantern key="lantern" spot={where.lantern} /> }] : []),
      ...where.flowers.map((flower, i) => ({ y: flower.y, node: <Flower key={`flower-${i}`} id={`island-flower-${i}`} spot={flower} color={flower.color} kind={flower.kind} /> })),
    ];
    return pieces.sort((a, b) => a.y - b.y).map((piece) => piece.node);
  }, [where]);

  return (
    <box
      id="island-scene"
      noLook
      absolute={FILL}
      clip={0}
      fill={s.sky[1]}
      gradient={{ angle: 180, stops: [[0, s.sky[0]], [0.48, s.sky[1]], [0.78, s.sky[2]]] }}
      onSize={(next) => {
        if (next.w > 0 && next.h > 0 && (next.w !== size.w || next.h !== size.h)) setSize({ w: next.w, h: next.h });
      }}
    >
      <IslandContext.Provider value={island}>
        <Sky />
        <Ground s={s} w={size.w} top={top} />
        {standing}
        <Sea />
        <Life where={where} shedders={shedders} />
        <Bursts bursts={bursts} />
      </IslandContext.Provider>
    </box>
  );
}
