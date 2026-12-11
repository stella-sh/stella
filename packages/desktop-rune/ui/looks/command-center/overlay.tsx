import { useContext, useMemo, useRef } from "react";
import { useI18n } from "@/shared/i18n";
import { TimelineEndClearanceContext } from "../../chat/ChatTimeline";
import { useViewport } from "../../kit/viewport";
import type { VectorPath } from "../../rune";
import { stellaBubbleMenu } from "../../shell/topbar/stella-bubble-menu";
import { useLookText } from "../seams";
import { DECK, DECK_RULE, HEAD, SEAM, STRIP, useColumns } from "./grid";
import { Code, Gloss, Tag, latin, slab, useEl, useFrame } from "./kit";
import { DISPLAY_ADVANCE, TITLE_ADVANCE, setWidth } from "./metrics";
import { FRAME_MS, LENGTH, dismiss, ops, phaseFrame, usePhase } from "./ops";
import { C, DISPLAY, TEXT, TITLE, clamp, pad, stripes } from "./palette";
import { ALERT_SLAB, Sheet } from "./sheet";
import { useSent } from "./signals";
import { WORDS, type Words } from "./words";

/** The hazard bands an alert lays under the header and over the deck. */
export const BAND = 28;
const PITCH = 40;
/** Points the stripes march in a frame: 36 a second. */
const MARCH = 1.2;

/** A band of hazard stripes, marching. */
export function HazardBand() {
  const w = useViewport((width) => Math.ceil(width / PITCH) * PITCH);
  const band = useEl();
  const paths = useMemo<VectorPath[]>(() => [{ d: stripes(w + 2 * PITCH, BAND - 4, PITCH), fill: C.redDim }], [w]);
  useFrame((now) => band.current?.set({ x: -((phaseFrame(now) * MARCH) % PITCH) }));
  return (
    <box w="full" h={BAND} shrink={false} fill={C.black} clip={0} inert>
      <vector ref={band} absolute={{ left: -PITCH, top: 2 }} w={w + 2 * PITCH} h={BAND - 4} viewBox={[w + 2 * PITCH, BAND - 4]} paths={paths} cache />
    </box>
  );
}

const outlined = { h: 30, px: 11, gap: 7, align: "center", border: "#FFFFFF", borderWidth: 2, fill: C.maroon } as const;
const MARK = (
  <row px={16} h={36} center fill="#0D0405" border="#3A0508" borderWidth={2}>
    <Gloss jp="危険" en="DANGER" size={24} color={C.redDim} tracking={8} />
  </row>
);

function Action({ id, tone, children, jp, en, onPress }: { id: string; tone: "primary" | "ghost"; children: string; jp?: string; en?: string; onPress: () => void }) {
  const primary = tone === "primary";
  return (
    <row id={id} role="button" label={children} focusable h={38} px={18} gap={8} align="center" shrink={false} fill={primary ? C.red : "#1A0B0D"} hoverFill={primary ? "#FF4552" : "#2B0F13"} border={primary ? C.red : "#8A4A50"} borderWidth={2} cursor="pointer" onPress={onPress}>
      <Tag size={16} color={primary ? C.black : "#E0C8CA"} tracking={1.9} inert>
        {children}
      </Tag>
      {jp ? <Gloss jp={jp} en={en} size={13} color={primary ? C.black : "#E0C8CA"} /> : null}
    </row>
  );
}

/**
 * An alert as it holds the window: the log dimmed under a plate that names the danger in the
 * console's largest lettering and says, in the app's own words, what failed. Pressing anywhere on
 * the dimmed log gives the window back, as does the plate's own key, and so does waiting.
 */
function Takeover({ t }: { t: Words }) {
  const { w, h, bay, strip } = useColumns();
  const { isRTL } = useI18n();
  const word = useEl();
  const left = useEl();
  const shown = useRef({ lit: -1, left: -1 });
  const fault = ops.fault;
  const at = useMemo(() => new Date(), []);
  const logW = w - bay;
  const plateW = Math.min(710, logW - 32);
  const room = h - STRIP - SEAM - strip - DECK - DECK_RULE - 2 * BAND;
  const plain = latin(t.danger);
  const size = plain ? Math.floor(clamp(((plateW - 80) / setWidth(DISPLAY_ADVANCE, t.danger, 1, 0.06)) * 1, 44, room > 520 ? 112 : 72)) : 56;

  useFrame((now) => {
    const s = shown.current;
    const f = phaseFrame(now);
    const lit = f - ALERT_SLAB[1] < 30 && Math.floor((f - ALERT_SLAB[1]) / 5) % 2 === 1 ? 0 : 1;
    if (lit !== s.lit) {
      s.lit = lit;
      word.current?.set({ opacity: lit ? 1 : 0.2 });
    }
    const seconds = Math.max(0, Math.ceil(((LENGTH.alert - f) * FRAME_MS) / 1000));
    if (seconds !== s.left) {
      s.left = seconds;
      left.current?.set({ children: `T-${pad(Math.floor(seconds / 60), 2)}:${pad(seconds % 60, 2)}` });
    }
  });

  return (
    <col
      id="ops-alert"
      absolute={isRTL ? { right: 0, top: STRIP + SEAM + BAND + strip } : { left: 0, top: STRIP + SEAM + BAND + strip }}
      w={logW}
      h={room}
      center
      fill="rgba(8,2,2,0.82)"
      enter="none"
      exit="none"
      instant
      onPress={dismiss}
    >
      <box w={plateW} pad={4} fill={C.black} shrink={false} onPress={() => undefined}>
        <col w="full" fill={C.maroon}>
          <row w="full" h={72} px={18} align="center" justify="between" inert>
            <row {...outlined}>
              <Tag size={16} color="#FFFFFF" tracking={1.9}>{`${t.alert} //`}</Tag>
              <Gloss jp="警告" en="WARNING" size={15} color="#FFFFFF" />
            </row>
            {plateW >= 520 ? MARK : null}
            <row {...outlined}>
              <Tag size={16} color="#FFFFFF" tracking={1.9}>{`SEQ ${pad(ops.seq, 4)}`}</Tag>
            </row>
          </row>
          <row w="full" h={Math.round(size * 1.16)} center fill={C.black} clip={0} inert>
            <text ref={word} family={plain ? DISPLAY : undefined} weight={plain ? undefined : 800} size={size} lineHeight={Math.round(size * 1.06)} tracking={plain ? size * 0.06 : 0} color={C.red} nowrap>
              {t.danger}
            </text>
          </row>
          <row w="full" h={48} px={18} align="center" justify="between" inert>
            <Code size={11} weight={600} color="#FFC9CD" tracking={1.6}>{`${fault?.unit ? t.units : t.notice} · ${pad(at.getHours(), 2)}:${pad(at.getMinutes(), 2)}:${pad(at.getSeconds(), 2)}`}</Code>
            <Code ref={left} size={11} weight={600} color="#FFC9CD" tracking={1.6}>
              T-00:00
            </Code>
          </row>
          <col w="full" px={22} pt={18} pb={20} gap={10} fill="#0D0405" border={C.red} borderSides={[2, 0, 0, 0]}>
            <Code size={12} weight={600} color={C.red} tracking={1.8} inert>
              {t.error}
            </Code>
            <text family={TEXT} size={17} weight={700} lineHeight={24} color="#FFFFFF" maxLines={3} inert>
              {fault?.title || t.emergency}
            </text>
            {fault?.detail ? (
              <text family={TEXT} size={13.8} lineHeight={22} color="#E0C8CA" maxLines={4} inert>
                {fault.detail}
              </text>
            ) : null}
            <row w="full" pt={8} gap={12} align="center">
              {fault?.unit ? (
                <Action
                  id="ops-alert-units"
                  tone="primary"
                  jp="稼働任務"
                  en="UNITS"
                  onPress={() => {
                    dismiss();
                    stellaBubbleMenu.set(true);
                  }}
                >
                  {t.units}
                </Action>
              ) : null}
              <box grow={1} minW={0} />
              <Action id="ops-alert-dismiss" tone={fault?.unit ? "ghost" : "primary"} onPress={dismiss}>
                {t.dismiss}
              </Action>
            </row>
          </col>
          <box inert absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} border={C.red} borderWidth={3} />
        </col>
      </box>
    </col>
  );
}

/**
 * What takes the window for a moment: the arrival, and an alert, which cuts to a red slab and
 * then holds as the danger plate until it is read. One flat frame of the phase's colour marks a
 * directive going out.
 */
export function Overlay() {
  const t = useLookText(WORDS);
  const width = useViewport((w) => Math.ceil(w / 80) * 80);
  const height = useViewport((_, h) => Math.ceil(h / 80) * 80);
  const phase = usePhase();
  const flash = useEl();
  const plate = useEl();
  const shown = useRef({ flare: 0, up: false });

  useFrame((now) => {
    const s = shown.current;
    const f = phaseFrame(now);
    const flare = ops.phase === "launch" && f < 2 ? 0.1 : 0;
    if (flare !== s.flare) {
      s.flare = flare;
      flash.current?.set({ paths: slab(width, height, C.orange), opacity: flare });
    }
    const up = ops.phase === "alert" && f >= ALERT_SLAB[1];
    if (up !== s.up) {
      s.up = up;
      plate.current?.set({ opacity: up ? 1 : 0, inert: !up });
    }
  });

  return (
    <>
      <vector ref={flash} inert absolute={{ left: 0, top: 0 }} w={width} h={height} viewBox={[width, height]} paths={[]} opacity={0} />
      {phase === "alert" ? (
        <box ref={plate} absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} opacity={0} inert instant>
          <Takeover t={t} />
        </box>
      ) : null}
      <box inert absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} clip={0}>
        <Sheet t={t} />
      </box>
    </>
  );
}

const CARD = 540;
const LEADING = 0.9;

/** Sets `words` on as few lines as their count allows, at most `most`, balancing their lengths. */
function stack(words: string[], most: number): string[] {
  if (words.length <= most) return words;
  const lines: string[] = [];
  const share = words.join(" ").length / most;
  let line = "";
  for (const word of words) {
    if (line && lines.length < most - 1 && line.length + word.length / 2 > share) {
      lines.push(line);
      line = word;
    } else line = line ? `${line} ${word}` : word;
  }
  lines.push(line);
  return lines;
}

/**
 * The empty log: a title card. The console's name and its standing order in a heavy serif, white
 * on black, each line set to the card's full width and stacked tight, between the channel's name
 * and its condition.
 */
export function AwaitingDirective() {
  const t = useLookText(WORDS);
  const sent = useSent();
  const { w, h, bay, strip } = useColumns();
  const composer = useContext(TimelineEndClearanceContext) || 190;
  const room = h - STRIP - SEAM - strip - DECK - DECK_RULE - HEAD - composer;
  const card = Math.max(220, Math.min(CARD, w - bay - 68));
  const plain = latin(t.awaiting);
  const lines = ["STELLA", ...stack(t.awaiting.split(" "), 2)];
  const cap = Math.max(34, (room - 110) / lines.length / LEADING);
  const sized = lines.map((line) => {
    const fit = plain ? card / setWidth(TITLE_ADVANCE, line, 1, 0.01) : card / (line.length * 1.02);
    return Math.floor(Math.min(fit, cap, plain ? 190 : 120));
  });
  return (
    <col id="ops-title-card" w={card} selfAlign="center" gap={0} pt={Math.max(8, Math.min(40, room * 0.06))} pb={composer} inert>
      <row w="full" pb={9} align="end" justify="between" gap={12} border="#F4F1EA" borderSides={[0, 0, 2, 0]}>
        <Tag size={15} color={C.orange} tracking={3.6} truncate shrink minW={0}>{`${t.input} // CH-01`}</Tag>
        <Gloss jp="指令入力" size={15} color="#F4F1EA" tracking={3} />
      </row>
      <col w="full" pt={14} pb={10} align={plain ? "stretch" : "start"}>
        {lines.map((line, i) => (
          <text
            key={i}
            family={i === 0 || plain ? TITLE : undefined}
            weight={i === 0 || plain ? undefined : 800}
            size={sized[i]!}
            lineHeight={Math.round(sized[i]! * LEADING)}
            tracking={sized[i]! * 0.01}
            color="#F4F1EA"
            nowrap
          >
            {line}
          </text>
        ))}
      </col>
      <row w="full" pt={12} align="center" justify="between" gap={12} border={C.rule} borderSides={[1.5, 0, 0, 0]}>
        <Gloss jp="待機中" en="STANDBY" size={24} color="#F4F1EA" tracking={5} />
        <Code size={12} weight={600} color={C.green} tracking={1.4} truncate shrink minW={0}>{`${t.standby} // SEQ ${pad(sent, 4)}`}</Code>
      </row>
    </col>
  );
}
