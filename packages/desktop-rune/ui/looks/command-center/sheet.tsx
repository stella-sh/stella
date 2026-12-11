import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useViewport } from "../../kit/viewport";
import type { VectorPath } from "../../rune";
import { useSceneLive } from "../seams";
import { lookState, useLookState } from "../store";
import { useI18n } from "@/shared/i18n";
import { DECK, DECK_RULE, SEAM, STRIP, useColumns } from "./grid";
import { useEl, useFrame } from "./kit";
import { ARRIVAL, arrivalFrame, arrive, endArrival, ops, phaseFrame } from "./ops";
import { C, DISPLAY, chevrons, hash, pad } from "./palette";
import { clockPath } from "./segments";
import { lettered, letters, outline, plate, tilePaths, tileWall, type Map } from "./project";
import type { Words } from "./words";

/** The foot of the log, where the composer and the try-on pill are: the sheet never covers it. */
const FOOT = DECK + DECK_RULE;
const CONSOLE_H = 156 + FOOT;
/** A sheet that mounts within this of the last one leaving is the same wearing (the interface was swapped in place). */
const SAME_WEARING_MS = 500;
/** Worn already when its code loads: the look came on with the app, which gets the short cut. */
let cameWithApp = lookState().worn === "command-center";
const LEFT = Symbol.for("stella.looks.command-center.left");
const memory = globalThis as { [LEFT]?: number };

const NONE: VectorPath[] = [];
const rect = (x: number, y: number, w: number, h: number) => `M${x} ${y}H${x + w}V${y + h}H${x}Z`;

/** The alert's first beat, in frames of its phase: the slab, before the danger plate holds the window. */
export const ALERT_SLAB = [2, 24] as const;
/** The big word on the slab: two frames bare, five on, two dimming, three bare. */
const slabWord = (f: number) => (f < 2 ? 0 : (f - 2) % 10 < 5 ? 1 : (f - 2) % 10 < 7 ? 0.4 : 0);

/** The tile plate as the sheet shows it: a wall receding to the left, leaning. */
export function tilePlate(w: number, h: number, cols: number, rows: number): Map {
  return plate(cols * 1.5 + 0.5, rows * 1.732, [
    [-0.12 * w, 0.2 * h],
    [0.95 * w, -0.55 * h],
    [1.3 * w, 1.05 * h],
    [0.02 * w, 1.3 * h],
  ]);
}

/**
 * What takes the whole window for a moment: the arrival when the look is put on (black, a flash,
 * emergency tiles turning up in perspective, the alert slab, the clock, then the panels coming
 * on one after another) and the slab an alert opens with. Only cuts and held frames.
 */
export function Sheet({ t }: { t: Words }) {
  const w = useViewport((width) => width);
  const full = useViewport((_, height) => height);
  const { bay, strip } = useColumns();
  const { isRTL } = useI18n();
  const bayX = isRTL ? 0 : w - bay;
  const logX = isRTL ? bay : 0;
  const h = Math.max(160, full - CONSOLE_H);
  const live = useSceneLive();
  const { worn, kept, tryOn } = useLookState();
  const [boot] = useState(() => {
    const from = cameWithApp ? ARRIVAL.reveal : 0;
    cameWithApp = false;
    return live && performance.now() - (memory[LEFT] ?? -1e9) > SAME_WEARING_MS ? from : -1;
  });
  const ground = useEl();
  const front = useEl();
  const word = useEl();
  const corners = useEl();
  const shown = useRef("");

  useLayoutEffect(() => {
    if (boot >= 0) arrive(boot);
    return () => {
      memory[LEFT] = performance.now();
      endArrival();
    };
  }, [boot]);
  const wearing = `${worn}:${kept}:${Boolean(tryOn)}`;
  const first = useRef(wearing);
  useEffect(() => {
    if (wearing !== first.current || !live) endArrival();
  }, [wearing, live]);

  const art = useMemo(() => {
    const tiles = tileWall(8, 4, 1);
    const onto = tilePlate(w, h, 8, 4);
    const name = lettered(t.emergency) ? t.emergency : "";
    const standing = tiles.map((tile) => {
      const out: VectorPath[] = [];
      tilePaths(out, onto, tile, 1, true, name);
      return out;
    });
    const band = Math.round(h * 0.17);
    const slab: VectorPath[] = [
      { d: rect(0, 0, w, h), fill: C.red },
      { d: chevrons(w, band, band * 1.5, false) + chevrons(w, band, band * 1.5, true, h - band) + rect(0, band + 12, w, 5) + rect(0, h - band - 17, w, 5), fill: C.black },
    ];
    const face = plate(260, 112, [
      [0.03 * w, 0.32 * h],
      [0.9 * w, 0.08 * h],
      [0.95 * w, 0.6 * h],
      [0.07 * w, 0.97 * h],
    ]);
    const digits: Map = (x, y) => face(x + 22, y + 30);
    const [ax, ay] = face(0, 56);
    const [bx, by] = face(10, 56);
    const unit = Math.hypot(bx - ax, by - ay) / 10;
    const modes = [t.standby, t.transmit, t.analysis, t.alert].map((mode, i) => (lettered(mode) && mode.length <= 9 ? mode : `MODE ${i + 1}`));
    let cells = "";
    let dim = "";
    modes.forEach((mode, i) => {
      if (i < 3) cells += outline(face, [22 + i * 56, 86, 72 + i * 56, 86, 72 + i * 56, 102, 22 + i * 56, 102]);
      if (i < 3) dim += letters(mode, 26 + i * 56, 91, 6, face);
    });
    const housing: VectorPath[] = [
      { d: outline(face, [0, 0, 260, 0, 260, 112, 0, 112]), fill: C.panel, stroke: C.orange, strokeWidth: 2 },
      { d: [0, 1, 2, 3, 4].map((k) => outline(face, [190 + k * 11, 20, 197 + k * 11, 8, 203 + k * 11, 8, 196 + k * 11, 20])).join(""), fill: C.red },
      { d: letters("OPS-01 // MIN:SEC", 22, 10, 8, face), stroke: C.orange, strokeWidth: unit * 1.3, cap: "butt" },
      { d: clockPath("888888", true, undefined, digits), fill: "#2a1a05" },
      { d: cells, stroke: C.orangeDim, strokeWidth: 1 },
      { d: dim, stroke: C.orangeDim, strokeWidth: unit * 0.9, cap: "butt" },
      { d: outline(face, [190, 86, 240, 86, 240, 102, 190, 102]), fill: C.red },
      { d: letters(modes[3]!, 194, 91, 6, face), stroke: C.black, strokeWidth: unit * 1.1, cap: "butt" },
    ];
    const foot: VectorPath[] = [{ d: rect(bayX, 0, bay, full - h) + rect(0, full - h - FOOT, w, FOOT), fill: C.black }];
    const alarmFoot: VectorPath[] = [{ d: rect(0, 0, w, full - h - FOOT), fill: C.red }];
    return { tiles, onto, name, standing, slab, digits, housing, foot, alarmFoot };
  }, [w, h, t, full, bay, bayX]);

  const draw = (now: number) => {
    const a = arrivalFrame(now);
    const f = phaseFrame(now);
    let key = "";
    let under: VectorPath[] = NONE;
    let over: VectorPath[] = NONE;
    let overX = 0;
    let big = 0;
    let foot: VectorPath[] = NONE;
    if (a >= 0) {
      foot = art.foot;
      key = `a${a}`;
      if (a < ARRIVAL.flash) {
        key = "black";
        under = [{ d: rect(0, 0, w, h), fill: C.black }];
      } else if (a < ARRIVAL.tiles) {
        under = [{ d: rect(0, 0, w, h), fill: a === ARRIVAL.flash ? C.orangeHot : C.orange }];
      } else if (a < ARRIVAL.count) {
        const at = a - ARRIVAL.tiles;
        const coming = Math.ceil(art.tiles.length / 13);
        under = [{ d: rect(0, 0, w, h), fill: C.black }];
        art.tiles.forEach((tile, i) => {
          const age = at - Math.floor(tile.rank / coming);
          if (age >= 2) under.push(...art.standing[i]!);
          else if (age >= 0) tilePaths(under, art.onto, tile, age ? 0.55 : 0.14, true, art.name);
        });
        if (a >= ARRIVAL.slab) {
          const s = a - ARRIVAL.slab;
          over = art.slab;
          overX = s === 0 ? w * 0.5 : 0;
          big = slabWord(s - 1);
          if (s > 0) under = NONE;
        }
      } else if (a < ARRIVAL.reveal) {
        const c = a - ARRIVAL.count;
        const day = new Date();
        const digits = pad(day.getMinutes(), 2) + pad(day.getSeconds(), 2) + pad(Math.floor(day.getMilliseconds() / 10), 2);
        under = [{ d: rect(0, 0, w, h), fill: C.black }, ...art.housing, { d: clockPath(digits, true, c === 0 ? (i) => Math.floor(hash(i * 7 + 3) * 128) : undefined, art.digits), fill: C.amber }];
      } else {
        const top = STRIP + SEAM + strip;
        const panels = [[0, 0, w, top], [bayX, top, bay, h - top], [logX, top, w - bay, h - top]].filter((panel) => panel[2]! > 0);
        const on = (a - ARRIVAL.reveal) / 3;
        let dark = "";
        const coming: VectorPath[] = [];
        panels.forEach(([x, y, pw, ph], i) => {
          if (i > on) dark += rect(x!, y!, pw!, ph!);
          else if (i === on) coming.push({ d: rect(x!, y!, pw!, ph!), fill: C.orangeDeep }, { d: rect(x! + 1.5, y! + 1.5, pw! - 3, ph! - 3), stroke: C.orange, strokeWidth: 3 });
        });
        under = dark ? [{ d: dark, fill: C.black }, ...coming] : coming;
        if (on >= panels.length - 1) foot = NONE;
      }
    } else if (ops.phase === "alert" && f >= ALERT_SLAB[0] && f < ALERT_SLAB[1]) {
      key = `s${f}`;
      over = art.slab;
      overX = f === ALERT_SLAB[0] ? w * 0.5 : 0;
      big = slabWord(f - ALERT_SLAB[0] - 1);
      foot = art.alarmFoot;
    }
    if (key === shown.current) return;
    shown.current = key;
    ground.current?.set({ paths: under });
    front.current?.set({ paths: over, x: overX });
    word.current?.set({ opacity: big });
    corners.current?.set({ paths: foot });
  };
  useFrame(draw);
  useLayoutEffect(() => draw(performance.now()));

  const wordSize = Math.round(Math.min(h * 0.5, (w * 0.94) / Math.max(3, t.alert.length * 0.47)));
  return (
    <>
      <box inert absolute={{ left: 0, top: 0 }} w={w} h={h} clip={0}>
        <vector ref={ground} absolute={{ left: 0, top: 0 }} w={w} h={h} viewBox={[w, h]} paths={boot >= 0 ? [{ d: rect(0, 0, w, h), fill: C.black }] : NONE} />
        <vector ref={front} absolute={{ left: 0, top: 0 }} w={w} h={h} viewBox={[w, h]} paths={NONE} />
        <text ref={word} absolute={{ left: 0, top: (h - wordSize * 1.02) / 2 }} w={w} textAlign="center" family={DISPLAY} size={wordSize} lineHeight={wordSize} tracking={wordSize * 0.02} color={C.black} opacity={0} nowrap>
          {t.alert}
        </text>
      </box>
      <vector ref={corners} inert absolute={{ left: 0, top: h }} w={w} h={full - h} viewBox={[w, full - h]} paths={NONE} />
    </>
  );
}
