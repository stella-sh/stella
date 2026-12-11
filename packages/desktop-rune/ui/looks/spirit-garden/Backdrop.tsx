import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { BoxProps, Drag } from "../../rune";
import { useLocale } from "../../shared/i18n";
import { useTokens } from "../../theme";
import { useSceneIdle, useSceneTick } from "../seams";
import { blank, DAPPLE, FAR_H, FAR_W, gardenArt, GLOW, SHADOW } from "./art";
import { MOON, MOON_RADIUS } from "./far";
import { BANK, BRANCH, CANOPY, FLOWER, LANTERN, SPRAY, TUFT } from "./near";
import { MOTES, Scene, type Mover } from "./scene";
import { PIP } from "./spirit";
import { speaks, voice } from "./text";

type PieceProps = Omit<BoxProps, "w" | "h" | "scale"> & {
  svg: string;
  /** The painting's own size. */
  w: number;
  h: number;
  /** Raster pixels per unit of the painting. */
  density?: number;
  /** How large it is shown. */
  size?: number;
  mover?: Mover;
};

/**
 * One painted piece. It mounts empty and takes its painting once it is on screen, so the painting
 * is made off the frame, and it is shown at any size without being painted again.
 */
function Piece({ svg, w, h, density = 2, size = 1, mover, ...rest }: PieceProps) {
  const empty = useMemo(() => blank(w, h), [w, h]);
  const [placed, setPlaced] = useState(false);
  useEffect(() => setPlaced(true), []);
  return <vector ref={mover?.ref as never} svg={placed ? svg : empty} w={(w * density) / 2} h={(h * density) / 2} scale={(size * 2) / density} inert {...rest} />;
}

const LANTERN_SIZE = 1.3;
const SHADOW_TILT = [0.05, -0.07];
/** In a window too narrow for the whole distance, the moon keeps this clear of the right edge, beside the reading column. */
const MOON_CLEAR = 22;
/** Left alone this long, the garden stops breathing and holds as a painting until someone comes back. */
const HOLDS_STILL_AFTER_MS = 30_000;

export function Backdrop() {
  const t = useTokens();
  const night = t.dark;
  voice.display = speaks(useLocale());
  const art = gardenArt(night);
  const mode = night ? "night" : "day";
  const sky = art.garden.far.sky;
  const [view, setView] = useState({ w: 1400, h: 900, known: false });
  const resize = useRef<ReturnType<typeof setTimeout>>(undefined);
  const k = Math.max(0.62, Math.min(1.15, Math.min(view.w / 1400, view.h / 880)));
  const farSize = Math.max(view.w / FAR_W, view.h / FAR_H);
  const centred = (view.w - FAR_W * farSize) / 2;
  const farShift = Math.max(view.w - FAR_W * farSize, Math.min(centred, view.w - (MOON_CLEAR + MOON_RADIUS * farSize) - MOON[0] * farSize)) - centred;

  const held = useRef<Scene>(null);
  if (!(held.current instanceof Scene)) held.current = new Scene();
  const garden = held.current;
  const scene = useMemo(() => garden.plan({ w: view.w, h: view.h, k, night }, art.garden), [garden, view.w, view.h, k, night, art.garden]);
  const away = useSceneIdle();
  const [still, setStill] = useState(false);
  useEffect(() => {
    if (!away) return;
    const timer = setTimeout(() => setStill(true), HOLDS_STILL_AFTER_MS);
    return () => {
      clearTimeout(timer);
      setStill(false);
    };
  }, [away]);
  scene.away = away;
  useSceneTick((_, dt) => scene.step(dt), { fps: 30, idleFps: still ? 0 : 6 });
  useLayoutEffect(() => scene.step(0));
  useEffect(() => () => clearTimeout(resize.current), []);

  const press = useRef({ x: 0, y: 0 });
  const onDrag = (drag: Drag) => {
    if (drag.phase === "start") press.current = { x: drag.x, y: drag.y };
    else if (drag.phase === "end" && Math.hypot(drag.x - press.current.x, drag.y - press.current.y) < 6) scene.tap(drag.x, drag.y);
  };
  const sides = useRef<number[]>([]);
  const pipSize = Math.max(0.82, Math.min(1.08, k)) * 1.3;
  const lantern = LANTERN_SIZE * k;

  return (
    <box
      id="garden"
      absolute={{ left: 0, top: 0, right: 0, bottom: 0 }}
      clip={0}
     
      gradient={{ angle: 180, stops: [[0, sky[0]], [0.4, sky[1]], [0.7, sky[3]], [1, art.garden.far.meadow[0]]] }}
      onSize={(s) => {
        clearTimeout(resize.current);
        const next = { w: s.w, h: s.h, known: true };
        if (!view.known) setView(next);
        else resize.current = setTimeout(() => setView((was) => (Math.abs(was.w - next.w) < 1 && Math.abs(was.h - next.h) < 1 ? was : next)), 140);
      }}
      onDrag={onDrag}
    >
      <Piece svg={art.wash} w={FAR_W} h={FAR_H} density={0.5} size={farSize} absolute={{ left: (view.w - FAR_W * 0.25) / 2 + farShift, bottom: 0 }} origin={[0.5, 1]} />
      <Piece svg={art.far} w={FAR_W} h={FAR_H} density={2.2} size={farSize} absolute={{ left: (view.w - FAR_W * 1.1) / 2 + farShift, bottom: 0 }} origin={[0.5, 1]} />
      {scene.shadows.map((mover, i) => (
        <Piece key={i} mover={mover} svg={art.shadow} w={SHADOW.w} h={SHADOW.h} density={0.5} size={(2.2 + i * 0.7) * k} rotate={SHADOW_TILT[i]} absolute={{ left: 0, top: view.h * (0.66 + i * 0.1) }} origin={[0, 0]} />
      ))}
      <Piece svg={art.banks[0]} w={BANK.w} h={BANK.h} density={1.5} size={k} absolute={{ left: 0, bottom: 0 }} origin={[0, 1]} />
      <Piece svg={art.banks[1]} w={BANK.w} h={BANK.h} density={1.5} size={k} absolute={{ right: 0, bottom: 0 }} origin={[1, 1]} />

      <box absolute={{ left: 64 * k, bottom: 86 * k }} w={LANTERN.w * lantern} h={LANTERN.h * lantern} cursor="pointer" onPress={() => scene.pressLantern()}>
        <Piece mover={scene.lantern.halo} svg={art.lamp} w={GLOW} h={GLOW} density={1} size={3.4 * k} opacity={0} absolute={{ left: 65 * lantern - GLOW / 4, top: 80 * lantern - GLOW / 4 }} origin={[0.5, 0.5]} />
        <Piece svg={art.lantern.dark} w={LANTERN.w} h={LANTERN.h} size={lantern} absolute={{ left: 0, bottom: 0 }} origin={[0, 1]} />
        <Piece mover={scene.lantern.lit} svg={art.lantern.lit} w={LANTERN.w} h={LANTERN.h} size={lantern} opacity={0} absolute={{ left: 0, bottom: 0 }} origin={[0, 1]} />
      </box>

      {scene.dapples.map((mover, i) => (
        <Piece key={i} mover={mover} svg={art.dapples[i]!} w={DAPPLE.w} h={DAPPLE.h} density={1} size={k} absolute={{ left: 0, bottom: 0 }} origin={[0, 1]} />
      ))}

      <Piece svg={art.canopy} w={CANOPY.w} h={CANOPY.h} density={1.6} size={k} absolute={{ left: 0, top: 0 }} origin={[0, 0]} />
      <Piece svg={art.branch} w={BRANCH.w} h={BRANCH.h} density={1.6} size={k} absolute={{ right: 0, top: 0 }} origin={[1, 0]} />
      {scene.sprays.map((spray, i) => (
        <box key={i} ref={spray.mover.ref as never} absolute={{ left: spray.x - SPRAY.w / 2, top: (i === 2 ? 120 : i === 1 ? 84 : 96) * k }} w={SPRAY.w} h={SPRAY.h} origin={[0.5, 0]} inert>
          <Piece key={mode} svg={art.sprays[scene.narrow ? (i ? 3 : 0) : i === 2 ? 3 : i]!} w={SPRAY.w} h={SPRAY.h} size={k} origin={[0.5, 0]} />
        </box>
      ))}

      {scene.tufts.map((tuft, i) => (
        <box key={i} ref={tuft.mover.ref as never} absolute={{ left: tuft.x - TUFT.w / 2, bottom: -6 }} w={TUFT.w} h={TUFT.h} origin={[0.5, 1]}>
          <Piece key={mode} svg={art.tufts[tuft.kind]!} w={TUFT.w} h={TUFT.h} size={tuft.size} origin={[0.5, 1]} />
          <box absolute={{ left: TUFT.w / 2 - 27 * k, bottom: 0 }} w={54 * k} h={112 * tuft.size} onHover={(inside) => scene.overTuft(i, inside)} onPress={() => scene.pressTuft(i)} />
        </box>
      ))}

      {scene.flowers.map((flower, i) => (
        <box key={i} ref={flower.sway.ref as never} absolute={{ left: flower.x - FLOWER.w / 2, bottom: -8 }} w={FLOWER.w} h={FLOWER.h} origin={[0.5, 1]}>
          <Piece mover={flower.halo} svg={art.halo} w={GLOW} h={GLOW} density={1} size={1.5 * flower.size} opacity={0} absolute={{ left: FLOWER.w / 2 - GLOW / 4, bottom: 94 * flower.size - GLOW / 4 }} origin={[0.5, 0.5]} />
          <Piece mover={flower.bud} svg={art.flowers[flower.kind].bud} w={FLOWER.w} h={FLOWER.h} size={flower.size} origin={[0.5, 1]} />
          <Piece mover={flower.bloom} svg={art.flowers[flower.kind].open} w={FLOWER.w} h={FLOWER.h} size={flower.size} origin={[0.5, 1]} absolute={{ left: 0, top: 0 }} />
          <box absolute={{ left: FLOWER.w / 2 - 28 * flower.size, bottom: 66 * flower.size }} w={56 * flower.size} h={58 * flower.size} cursor="pointer" onPress={() => scene.pressFlower(i)} />
        </box>
      ))}

      {scene.pips.map((pip, i) => (
        <box key={i} ref={pip.place.ref as never} absolute={{ left: 0, bottom: 0 }} w={190} h={PIP.h * pipSize + 44} y={DIVE_START}>
          <box absolute={{ left: 0, top: 0, bottom: 0 }} w={68} onHover={(inside) => scene.nearPip(i, inside ? (sides.current[i] = -1) : 0)} />
          <box absolute={{ right: 0, top: 0, bottom: 0 }} w={68} onHover={(inside) => scene.nearPip(i, inside ? (sides.current[i] = 1) : 0)} />
          <vector
            ref={pip.body.ref as never}
            viewBox={[PIP.w, PIP.h]}
            paths={[]}
            w={PIP.w * pipSize}
            h={PIP.h * pipSize}
            absolute={{ left: 95 - (PIP.w * pipSize) / 2, bottom: 0 }}
            origin={[0.5, 0.7]}
            cursor="pointer"
           
            onHover={(inside) => scene.nearPip(i, inside ? (sides.current[i] ?? 1) : 0)}
            onPress={() => scene.pressPip(i)}
          />
        </box>
      ))}

      {scene.fringe.map((tuft, i) => (
        <box key={i} ref={tuft.mover.ref as never} absolute={{ left: tuft.x - TUFT.w / 2, bottom: -8 }} w={TUFT.w} h={TUFT.h} origin={[0.5, 1]} inert>
          <Piece key={mode} svg={art.tufts[tuft.kind]!} w={TUFT.w} h={TUFT.h} size={tuft.size} origin={[0.5, 1]} />
        </box>
      ))}

      {Array.from({ length: MOTES }, (_, i) => (
        <vector key={i} ref={scene.motes[i]!.mover.ref as never} viewBox={[24, 24]} paths={[]} w={24} h={24} absolute={{ left: 0, top: 0 }} x={-60} y={-60} inert />
      ))}
      <vector ref={scene.fly.mover.ref as never} viewBox={[48, 30]} paths={[]} w={48} h={30} absolute={{ left: 0, top: 0 }} x={-90} y={-90} cursor="pointer" onPress={() => scene.pressFly()} />
    </box>
  );
}

const DIVE_START = 200;
