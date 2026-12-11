import { memo, useEffect, useRef } from "react";
import type { VectorPath } from "../../rune";
import { useTasksSummary } from "../live";
import { wakeScene } from "../seams";
import { INSET, TELEMETRY } from "./grid";
import { Code, Gloss, PLATE_TRIM, Plate, Tag, latin, useAccent, useEl, useFrame } from "./kit";
import { FRAME_MS, endArrival, ops, poke, sample, showDisplay, useDisplayOpen } from "./ops";
import { C, KANJI, pad } from "./palette";
import { CLOCK_VIEW, clockPath } from "./segments";
import { MissionClock, Reply, Units, useNextRun, useUnits } from "./panes";
import { ANALYSIS, EMERGENCY, REST, UNITS, type Program } from "./programs";
import { lettered } from "./project";
import type { Words } from "./words";

const NONE: VectorPath[] = [];
/** How often a program redraws, in ms: at rest, while Stella works, in an alert, and with hands off the app. */
const STEP = { rest: 100, analysis: 66, alert: FRAME_MS, away: 3000 };
/** The step a program is shown at while nothing may move: drawn in, mid-run. */
const STILL_AT = 60;
/** A cut holds one flat frame of the incoming program's colour before the program shows. */
const CUT_MS = 2 * FRAME_MS;
const JP: Record<string, string> = { "PS-10": "解析", "EM-00": "緊急", "RG-40": "稼働", "RN-60": "待機" };
/** While units are out the unit board takes the field when one starts, and again each minute, for this long. */
const UNIT_BOARD_MS = 12_000;
const UNIT_BOARD_EVERY = 60_000;
const flat = (w: number, h: number, fill: string): VectorPath[] => [{ d: `M0 0H${w}V${h}H0Z`, fill }];

/**
 * The display's field: one program at a time, edge to edge, redrawn in steps. What Stella is doing
 * chooses it: the scope while a reply is in hand, the unit board when a unit goes out, the
 * emergency tiles on a failure, and otherwise the reticle at rest. Every change is a cut through
 * one flat frame.
 */
const Field = memo(function Field({ w, h, scale, view, code, t }: { w: number; h: number; scale: number; view: [number, number]; code: (text: string, jp: string) => void; t: Words }) {
  const still = useEl();
  const drawn = useEl();
  const state = useRef({ program: undefined as Program | undefined, size: "", cutAt: 0, stepAt: 0, n: 0, held: false, flashed: false, units: 0, unitsAt: 0 });
  const vw = Math.round(w * scale);
  const vh = Math.round(h * scale);
  const names: Record<string, string> = { "RN-60": t.scan, "PS-10": t.analysis, "EM-00": t.emergency, "RG-40": t.units };
  const word = lettered(t.emergency) ? t.emergency : "";
  const phases = [t.accepted, t.analysis, t.answer].map((name) => (lettered(name) && name.length <= 10 ? name : ""));
  const top = Math.round(view[0] * scale);
  const bottom = Math.round(view[1] * scale);
  useEffect(() => {
    state.current.size = "";
  }, [t]);

  useFrame((now) => {
    const s = state.current;
    const phase = ops.phase;
    if (ops.units > s.units) s.unitsAt = now;
    s.units = ops.units;
    const board = ops.units > 0 && (now - s.unitsAt) % UNIT_BOARD_EVERY < UNIT_BOARD_MS;
    const program = phase === "alert" ? EMERGENCY : phase === "launch" || phase === "analysis" ? ANALYSIS : board ? UNITS : REST;
    const size = `${w}:${h}:${top}:${bottom}`;
    if (program !== s.program || size !== s.size) {
      if (program !== s.program) {
        s.cutAt = now;
        s.n = 0;
        s.flashed = !ops.live || !s.program;
        if (ops.live) poke(400);
      }
      s.program = program;
      s.size = size;
      s.stepAt = 0;
      s.held = false;
      still.current?.set({ paths: s.flashed ? (program.still?.(vw, vh, top, bottom) ?? NONE) : NONE });
      const name = names[program.code];
      code(name && latin(name) ? `${program.code} // ${name}` : program.code, JP[program.code] ?? "");
    }
    if (!s.flashed) {
      if (now - s.cutAt < CUT_MS) {
        if (s.stepAt !== -1) {
          s.stepAt = -1;
          drawn.current?.set({ paths: flat(vw, vh, program.flash ?? C.black) });
        }
        return;
      }
      s.flashed = true;
      s.stepAt = 0;
      still.current?.set({ paths: program.still?.(vw, vh, top, bottom) ?? NONE });
    }
    if (ops.live && !ops.covered) s.held = false;
    else if (s.held) return;
    else s.held = true;
    const period = program === EMERGENCY ? STEP.alert : program === ANALYSIS ? STEP.analysis : now < ops.burstUntil ? FRAME_MS : ops.away ? STEP.away : STEP.rest;
    if (ops.live && now - s.stepAt < period - 4) return;
    s.stepAt = now;
    if (program === ANALYSIS) sample(period);
    const running = ops.streaming || phase === "launch";
    drawn.current?.set({
      paths: program.draw({ w: vw, h: vh, top, bottom, n: ops.live ? s.n : STILL_AT, stage: running ? ops.stage : ops.took > 0 ? 3 : -1, word, phases, flow: ops.flow, elapsed: running && ops.directiveAt ? now - ops.directiveAt : ops.took, chars: ops.chars, rate: ops.rate, units: ops.units }),
    });
    s.n++;
  });

  const press = () => {
    wakeScene();
    endArrival();
    poke(900);
  };

  return (
    <box absolute={{ left: 0, top: 0 }} w={w} h={h} fill={C.black} clip={0} onDrag={(d) => d.phase === "start" && press()}>
      <vector ref={still} inert absolute={{ left: 0, top: 0 }} w={w} h={h} viewBox={[vw, vh]} paths={NONE} cache />
      <vector ref={drawn} inert absolute={{ left: 0, top: 0 }} w={w} h={h} viewBox={[vw, vh]} paths={NONE} />
    </box>
  );
});

/** Reports how many units are out to the display, which shows the unit board for them. */
function useUnitsOut() {
  const { running } = useTasksSummary();
  useEffect(() => {
    ops.units = running;
  }, [running]);
}

/** The program on the field, named on a solid tag at the viewport's corner, with its second voice where it has one. */
function useProgramTag() {
  const name = useEl();
  const jp = useEl();
  const last = useRef<[string, string]>([" ", ""]);
  const set = useRef((text: string, gloss: string) => {
    last.current = [text, gloss];
    name.current?.set({ children: text });
    jp.current?.set({ children: gloss || " ", opacity: gloss ? 1 : 0 });
  }).current;
  const accent = useAccent();
  useEffect(() => set(...last.current), [set]);
  const tag = (
    <row h={22} px={8} gap={7} align="center" fill={accent.hot} inert>
      <Tag ref={name} size={13} color={C.black}>
        {" "}
      </Tag>
      <text ref={jp} family={KANJI} size={12} lineHeight={15} color={C.black} nowrap opacity={0}>
        {" "}
      </text>
    </row>
  );
  return [tag, set] as const;
}

const CORNER = 16;
const corner = (sides: [number, number, number, number], at: object, tone: string) => <box inert absolute={at} w={CORNER} h={CORNER} border={tone} borderSides={sides} />;

/**
 * The display bay: the field edge to edge, and laid over it as solid plates the instruments that
 * are true. The mission clock across the top, the units out and the reply in hand at the foot,
 * and between them the open viewport, bracketed, where the program runs unobstructed.
 */
export const Display = memo(function Display({ w, h, t }: { w: number; h: number; t: Words }) {
  useUnitsOut();
  const [tag, code] = useProgramTag();
  const { hot } = useAccent();
  const inner = w - 2 * INSET;
  const left = Math.round(((inner - 10) * 1.15) / 2);
  const right = inner - 10 - left;
  const pw = Math.floor((right - PLATE_TRIM - 22 - 8) / 3);
  const foot = h >= 560;
  const top = 14 + 178;
  const bottom = foot ? 14 + 166 : 14;
  return (
    <box id="ops-display" w={w} h={h} shrink={false} clip={0}>
      <Field w={w} h={h} scale={1} view={[top, h - bottom]} code={code} t={t} />
      <box absolute={{ left: INSET, top: 14 }}>
        <MissionClock w={inner} t={t} />
      </box>
      {corner([2, 0, 0, 2], { left: INSET, top }, hot)}
      {corner([2, 2, 0, 0], { right: INSET, top }, hot)}
      {corner([0, 0, 2, 2], { left: INSET, bottom }, hot)}
      {corner([0, 2, 2, 0], { right: INSET, bottom }, hot)}
      <box absolute={{ left: INSET + 10, top: top + 10 }}>{tag}</box>
      {foot ? (
        <row absolute={{ left: INSET, right: INSET, bottom: 14 }} gap={10} align="stretch">
          <Units t={t} limit={3} w={left} />
          <Reply t={t} pw={pw} w={right} />
        </row>
      ) : null}
    </box>
  );
});

const MINI_W = 150;
const MINI_H = Math.round((MINI_W * CLOCK_VIEW[1]) / CLOCK_VIEW[0]);
const MINI_GHOST: VectorPath[] = [{ d: clockPath("888888", true), fill: "#2A1705" }];

/**
 * The bay's stand-in in a window too narrow for it: a strip under the header with the field
 * running behind, the mission clock in small, the units out, and the program's name.
 */
export const Telemetry = memo(function Telemetry({ w, t }: { w: number; t: Words }) {
  useUnitsOut();
  const [, code] = useProgramTag();
  const open = useDisplayOpen();
  const { hot } = useAccent();
  useEffect(() => () => showDisplay(false), []);
  const at = useNextRun();
  const { active } = useUnits();
  const face = useEl();
  const shown = useRef("");
  useFrame(() => {
    let digits = "";
    if (at) {
      const left = Math.max(0, Math.floor((at - Date.now()) / 1000));
      digits = pad(Math.min(99, Math.floor(left / 3600)), 2) + pad(Math.floor(left / 60) % 60, 2) + pad(left % 60, 2);
    }
    if (digits === shown.current) return;
    shown.current = digits;
    face.current?.set({ paths: digits ? [{ d: clockPath(digits, true), fill: C.amber }] : [] });
  });
  const tone = active ? C.orange : C.green;
  return (
    <box id="ops-telemetry" w={w} h={TELEMETRY} shrink={false} clip={0} border={C.orange} borderSides={[0, 0, 2, 0]}>
      <Field w={w} h={TELEMETRY - 2} scale={2.2} view={[0, TELEMETRY - 2]} code={code} t={t} />
      <row absolute={{ left: 12, right: 12, top: 0, bottom: 2 }} align="center" gap={10}>
        <Plate inner={{ px: 9, py: 6, gap: 3 }} inert>
          <row gap={6} align="center">
            <Tag size={10.5} color={C.orange}>
              {at ? `${t.nextRun} T-` : t.noRun}
            </Tag>
          </row>
          <box w={MINI_W} h={MINI_H}>
            <vector absolute={{ left: 0, top: 0 }} w={MINI_W} h={MINI_H} viewBox={CLOCK_VIEW} paths={MINI_GHOST} cache />
            <vector ref={face} absolute={{ left: 0, top: 0 }} w={MINI_W} h={MINI_H} viewBox={CLOCK_VIEW} paths={[]} />
          </box>
        </Plate>
        <Plate tone={tone} inner={{ px: 9, py: 6, gap: 2, align: "center" }} inert>
          <Tag size={10.5} color={tone}>
            {t.units}
          </Tag>
          <Code size={22} weight={700} color={tone} lineHeight={34}>
            {pad(active, 2)}
          </Code>
        </Plate>
        <box grow={1} minW={0} inert />
        <row id="ops-display-key" role="button" focusable label={t.display} h={32} px={10} gap={7} align="center" shrink={false} fill={open ? hot : C.black} hoverFill={open ? hot : C.orangeDeep} border={hot} borderWidth={2} onPress={() => showDisplay(!open)}>
          {w >= 500 && latin(t.display) ? (
            <Tag size={14.5} color={open ? C.black : "#E8DFD1"} tracking={1.7} inert>
              {t.display}
            </Tag>
          ) : null}
          <Gloss jp="画面" en="DISPLAY" size={12} color={open ? C.black : hot} inert />
        </row>
      </row>
    </box>
  );
});
