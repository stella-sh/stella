import { useContext, useEffect, useRef, type ReactNode } from "react";
import { ChatMessagesContext } from "@/context/chat-messages-context";
import { ChatRuntimeContext } from "@/context/chat-runtime-context";
import { useI18n } from "@/shared/i18n";
import { useViewport } from "../../kit/viewport";
import type { BoxProps, VectorPath } from "../../rune";
import { useLookText } from "../seams";
import type { SurfaceAbout, SurfaceSlot, SurfaceStyler } from "../types";
import { Code, Gloss, Tag, Ticks, latin, useEl, useFrame } from "./kit";
import { FRAME_MS, ops, usePhase } from "./ops";
import { C, MONO, TITLE, pad, stripes } from "./palette";
import { Alarm, ChatSignals } from "./signals";
import { WORDS } from "./words";

/** A panel cutting in: lit for a frame, dark for one, half lit for one, then itself. Nothing when the display is held still. */
const FLOOD = "M0 0H4000V3000H0Z";
const FLASH = [0.85, 0, 0.4, 0];

function Flash({ color }: { color: string }) {
  const el = useEl();
  useEffect(() => {
    if (!ops.live) return;
    const steps = FLASH.map((opacity, i) => setTimeout(() => el.current?.set({ paths: opacity ? [{ d: FLOOD, fill: color, opacity }] : [] }), i * FRAME_MS));
    return () => steps.forEach(clearTimeout);
  }, []);
  return <vector ref={el} inert absolute={{ left: 0, top: 0 }} w={4} h={4} viewBox={[4, 4]} paths={[]} />;
}

const HEADER = 20;
type Message = { _id: string; type: string; timestamp: number; payload?: { usage?: { output?: number } } };

/** The tokens a reply came to, as the message itself records them; 0 when it does not say. */
function tokens(messages: Message[] | null, about?: SurfaceAbout): number {
  if (!messages || !about) return 0;
  const message = messages.find((entry) => entry._id === about.id) ?? messages.find((entry) => entry.type === "assistant_message" && entry.timestamp === about.at);
  return message?.payload?.usage?.output ?? 0;
}

/** A log entry's header: who sent it on a solid plate, when, the tokens a reply came to, and a rule to the pane's edge. The reply in hand wears cyan. */
function Entry({ about, mine }: { about?: SurfaceAbout; mine: boolean }) {
  const t = useLookText(WORDS);
  const phase = usePhase();
  const messages = useContext(ChatMessagesContext);
  const live = !mine && Boolean(about?.last) && (phase === "launch" || phase === "analysis");
  const tone = mine ? C.orange : live ? C.cyan : C.green;
  const at = about?.at ? new Date(about.at) : null;
  const time = at ? `${pad(at.getHours(), 2)}:${pad(at.getMinutes(), 2)}:${pad(at.getSeconds(), 2)}` : "--:--:--";
  const out = mine || live ? 0 : tokens(messages as Message[] | null, about);
  return (
    <row inert absolute={{ left: 0, top: 0, right: 0 }} h={HEADER} gap={10} align="center">
      <row h={HEADER} px={9} gap={6} align="center" fill={tone} shrink={false}>
        <Tag size={14} color={C.black} tracking={1.7}>
          {mine ? t.operator : "STELLA"}
        </Tag>
        {live ? <Gloss jp="出力中" en="OUTPUT" size={12} color={C.black} /> : null}
      </row>
      <Code size={11.5} weight={500} color={C.textWeak} shrink={false}>
        {time}
      </Code>
      {out > 0 ? (
        <Code size={11.5} weight={500} color={C.green} shrink={false}>{`${pad(out, 4)} TOK`}</Code>
      ) : null}
      <box grow={1} minW={0} h={1} fill={mine ? C.ruleDim : "#14331E"} />
    </row>
  );
}

/** The date line as a small title card: the app's own wording in the serif, boxed, on a rule across the log. */
function DayCard({ label }: { label: string }) {
  const plain = latin(label);
  return (
    <row w="full" gap={14} align="center" inert>
      <box grow={1} h={1} fill="#3B2008" />
      <row px={12} h={22} gap={8} align="center" fill={C.black} border={C.rule} borderWidth={1} shrink={false}>
        <text family={plain ? TITLE : undefined} weight={plain ? undefined : 700} size={13} lineHeight={16} tracking={plain ? 1.4 : 0} color={C.text} nowrap>
          {plain ? label.toLocaleUpperCase() : label}
        </text>
        <Gloss jp="通信記録" en="LOG" size={10} />
      </row>
      <box grow={1} h={1} fill="#3B2008" />
    </row>
  );
}

const KIND_CODE: Record<string, string> = { markdown: "MD", text: "TXT", image: "IMG", pdf: "PDF", "canvas-html": "APP", html: "HTM", csv: "CSV", json: "JSON", code: "SRC", video: "VID", audio: "AUD", office: "DOC" };
const capOf = (kind?: string, name?: string) => {
  const ext = /\.([a-z0-9]{1,4})$/iu.exec(name ?? "")?.[1];
  return (ext ?? KIND_CODE[kind ?? ""] ?? "FILE").toUpperCase();
};
const CAP = 34;

const OPEN = 30;
const OPEN_MARK: VectorPath[] = [{ d: "M3 9L9 3M4.2 3H9V7.8", stroke: C.amber, strokeWidth: 1.6, cap: "butt" }];

/** A file as a data cartridge: its kind on a solid cap, and at its end the mark that it opens. */
function Cartridge({ kind, name }: { kind?: string; name?: string }) {
  return (
    <>
      <row inert absolute={{ left: 0, top: 0, bottom: 0 }} w={CAP} center fill={C.orange}>
        <Tag size={13} color={C.black} tracking={0.8}>
          {capOf(kind, name)}
        </Tag>
      </row>
      <row inert absolute={{ right: 0, top: 0, bottom: 0 }} w={OPEN} center border={C.rule} borderSides={[0, 0, 0, 1.5]}>
        <vector w={12} h={12} viewBox={[12, 12]} paths={OPEN_MARK} />
      </row>
    </>
  );
}

const abort = () => ops.stop?.();

/**
 * The send key's face: the word twice on a solid plate that reaches the well's edges. While a
 * reply is in hand and nothing is typed, the same key stops it, and says so in red.
 */
function SendFace({ armed }: { armed: boolean }) {
  const t = useLookText(WORDS);
  const working = Boolean(useContext(ChatRuntimeContext)?.conversation?.isStreaming);
  const stops = working && !armed;
  const plate = useEl();
  const shown = useRef("");
  useFrame((now) => {
    const lit = !stops && ops.phase === "launch" && Math.floor(now / FRAME_MS / 5) % 2 === 0;
    const fill = stops ? C.redDim : lit ? C.amber : C.orange;
    if (fill === shown.current) return;
    shown.current = fill;
    plate.current?.set({ paths: [{ d: FLOOD, fill }] });
  });
  const ink = stops ? C.text : C.black;
  return (
    <>
      <ChatSignals />
      <box inert absolute={{ left: -8, top: -9, right: -8, bottom: -9 }} clip={0}>
        <vector ref={plate} absolute={{ left: 0, top: 0 }} w={400} h={200} viewBox={[400, 200]} paths={[{ d: FLOOD, fill: stops ? C.redDim : C.orange }]} />
      </box>
      <row inert gap={8} align="center">
        <Tag size={17} color={ink} tracking={1.7}>
          {stops ? t.abort : t.send}
        </Tag>
        <box w={1.5} h={14} fill={ink} />
        <Gloss jp={stops ? "中止" : "送信"} en={stops ? "ABORT" : "SEND"} size={12} color={ink} />
      </row>
    </>
  );
}

/** The attach key's cell at the well's start. */
function AddCell() {
  const { isRTL } = useI18n();
  return <box inert absolute={isRTL ? { left: -8, top: -9, right: -9, bottom: -9 } : { left: -9, top: -9, right: -8, bottom: -9 }} fill={C.panelUp} border={C.rule} borderSides={isRTL ? [0, 0, 0, 1.5] : [0, 1.5, 0, 0]} />;
}

const GLYPH: Record<string, VectorPath[]> = {
  clock: [{ d: "M7 1.3A5.7 5.7 0 1 0 7 12.7A5.7 5.7 0 1 0 7 1.3ZM7 3.9V7.1L9.3 8.5", stroke: "#E8DFD1", strokeWidth: 1.5, cap: "butt" }],
  person: [{ d: "M7 7A2.5 2.5 0 1 0 7 2A2.5 2.5 0 1 0 7 7ZM2.3 12.6C2.7 10 4.6 9 7 9S11.3 10 11.7 12.6", stroke: "#E8DFD1", strokeWidth: 1.5, cap: "butt" }],
  drop: [{ d: "M1 2H7L4 6Z", fill: "#9C7A54" }],
};

/** A header key's face: its glyph and its own name in the readout face, which a narrow window drops. */
function KeyFace({ glyph, word }: { glyph: "clock" | "person"; word: string }) {
  const wide = useViewport((w) => w >= 1180);
  const plain = latin(word);
  return (
    <>
      <vector inert w={14} h={14} viewBox={[14, 14]} paths={GLYPH[glyph]!} shrink={false} />
      {wide && word ? (
        <text inert family={plain ? MONO : undefined} size={11.5} weight={600} lineHeight={14} tracking={plain ? 0.7 : 0} color="#E8DFD1" nowrap truncate maxW={150}>
          {plain ? word.toLocaleUpperCase() : word}
        </text>
      ) : null}
    </>
  );
}

/** The AI key's face: a solid tag, and the model the picker has chosen, in its own words. */
function ModelFace({ model, compact }: { model: string; compact: boolean }) {
  const wide = useViewport((w) => w >= 760);
  const alert = usePhase() === "alert";
  return (
    <>
      <row inert h={16} px={4} align="center" fill={alert ? C.red : C.orange} shrink={false}>
        <text family={MONO} size={10} weight={700} lineHeight={12} color={C.black} nowrap>
          AI
        </text>
      </row>
      {!compact && wide && model ? (
        <>
          <text inert family={MONO} size={11.5} weight={600} lineHeight={14} tracking={0.7} color="#E8DFD1" nowrap truncate maxW={170}>
            {model.toLocaleUpperCase()}
          </text>
          <vector inert w={8} h={8} viewBox={[8, 8]} paths={GLYPH.drop!} shrink={false} />
        </>
      ) : null}
    </>
  );
}

const TOAST_TONE: Record<string, string> = { error: C.red, success: C.green, loading: C.amber, default: C.orange };
const PLATE_HEAD = 15;

/** A warning plate: a hazard-striped top edge with the plate's kind stamped on a tab. */
function Plate({ variant, title, detail }: { variant: string; title?: string; detail?: string }) {
  const t = useLookText(WORDS);
  const tone = TOAST_TONE[variant] ?? C.orange;
  const word = variant === "error" ? t.error : variant === "success" ? t.allClear : variant === "loading" ? t.standby : t.notice;
  return (
    <>
      <box inert absolute={{ left: 0, top: 0, bottom: 0 }} w={4} fill={C.black} />
      <vector inert absolute={{ left: 0, top: 0 }} w={640} h={5} viewBox={[640, 5]} paths={[{ d: stripes(640, 5, 10), fill: tone }]} cache />
      <row inert absolute={{ left: 16, top: 0 }} h={PLATE_HEAD} px={7} align="center" fill={tone}>
        <Tag size={10} color={C.black}>
          {word}
        </Tag>
      </row>
      <Ticks color={tone} out={0} />
      <Flash color={tone} />
      {variant === "error" ? <Alarm title={title} detail={detail} /> : null}
    </>
  );
}

const MENU_HEAD = 16;

/** A selection matrix's header strip. */
function Matrix() {
  const t = useLookText(WORDS);
  return (
    <>
      <row inert absolute={{ left: 1, top: 1, right: 1 }} h={MENU_HEAD} px={8} align="center" justify="between" fill={C.orangeDeep}>
        <Tag size={10}>{`▶ ${t.select}`}</Tag>
        <Code size={8} color={C.orangeDim}>
          SEL-0
        </Code>
      </row>
      <Ticks len={8} out={0} width={2} />
      <Flash color={C.orange} />
    </>
  );
}

const HAZARD_H = 3;
const HAZARD: VectorPath[] = [
  { d: `M0 0H1600V${HAZARD_H}H0Z`, fill: C.black },
  { d: stripes(1600, HAZARD_H, 8), fill: C.amber },
];

/** The striped edge of a control that destroys something. */
const Hazard = () => <vector inert absolute={{ left: 0, bottom: 0 }} w={4} h={HAZARD_H} viewBox={[4, HAZARD_H]} paths={HAZARD} />;

/** In an alert a header key's edge turns with the rest of the console. */
function AlertEdge() {
  return usePhase() === "alert" ? <box inert absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} border={C.redDim} borderWidth={1.5} /> : null;
}
const EDGE = <AlertEdge />;

const frame = (props: BoxProps, over?: ReactNode, under?: ReactNode, content?: ReactNode) => ({ props, over, under, content });
const plain: BoxProps = { fx: undefined, gradient: undefined, shadows: undefined, radius: 0 };
const ENTRY: BoxProps = { ...plain, fill: undefined, border: undefined, w: "full", maxW: "100%", px: 0, pt: HEADER + 10, pb: 12 };
const KEY: BoxProps = { ...plain, h: 32, fill: C.well, border: C.key, borderWidth: 1.5, hoverFill: C.orangeDeep };

export const surfaces: Partial<Record<SurfaceSlot, SurfaceStyler>> = {
  "topbar.capsule": () => frame({ ...plain, fill: undefined, border: undefined, h: 32, gap: 8 }),
  "topbar.button": (props, { about }) => {
    const id = about?.id;
    const name = typeof props.label === "string" ? props.label : "";
    if (id === "work-models-button") {
      const model = typeof props.title === "string" ? (props.title.split(" · ")[0] ?? "") : "";
      return frame({ ...KEY, w: undefined, px: 8, pr: 8, gap: 8 }, EDGE, undefined, <ModelFace model={model} compact={props.w !== undefined} />);
    }
    if (id === "topbar-schedule-button") return frame({ ...KEY, w: undefined, px: 9, pr: 9, gap: 7 }, EDGE, undefined, <KeyFace glyph="clock" word={name} />);
    if (id === "shell-settings-menu-trigger" || id === "shell-topbar-account-signin") return frame({ ...KEY, w: undefined, px: 9, pr: 9, gap: 7 }, EDGE, undefined, <KeyFace glyph="person" word={name} />);
    return frame({ ...KEY, w: props.w === undefined ? undefined : 34 }, EDGE);
  },
  "topbar.stella": () => frame({ ...plain, fill: undefined, border: undefined, h: 30, minW: 34 }),
  composer: () => frame({ ...plain, fill: C.black, border: C.orange, borderWidth: 2, pad: 2, clip: 0, minH: 54, justify: "center" }),
  "composer.control": (props, { variant }) =>
    variant === "send"
      ? frame(
          { ...plain, fill: undefined, border: undefined, hoverFill: undefined, w: undefined, minW: 72, px: 10, opacity: 1, hoverOpacity: undefined, scale: 1, ml: 8, disabled: false, focusable: true, cursor: "default", onPress: props.onPress ?? abort },
          undefined,
          undefined,
          <SendFace armed={!props.disabled} />,
        )
      : variant === "add"
        ? frame({ ...plain, fill: undefined, border: undefined, hoverFill: undefined, mr: 8 }, undefined, <AddCell />)
        : variant === "tool"
          ? typeof props.id === "string" && props.id.startsWith("composer-add")
            ? frame({ ...plain, fill: undefined, border: undefined, hoverFill: undefined, mr: 8 }, undefined, <AddCell />)
            : frame({ ...plain, fill: undefined, border: undefined, hoverFill: C.orangeDeep })
          : frame({ ...plain, fill: C.well, border: C.key, borderWidth: 1.5, hoverFill: C.orangeDeep }),
  chip: () => frame({ ...plain, fill: C.well, border: C.key, borderWidth: 1.5, hoverFill: C.orangeDeep }),
  "chat.day": (_props, { about }) => frame({ pt: 2, pb: 14 }, undefined, undefined, <DayCard label={about?.name ?? ""} />),
  "file.pill": (_props, { about }) => frame({ ...plain, fill: "#0E0B08", hoverFill: C.orangeDeep, border: C.orange, borderWidth: 1.5, h: 32, py: 0, pt: 0, pb: 0, pl: CAP + 2, pr: CAP + 2, clip: 0 }, <Cartridge kind={about?.id} name={about?.name} />),
  "bubble.user": (_props, { about }) => frame({ ...ENTRY }, <Entry about={about} mine />),
  "bubble.assistant": (_props, { about }) => frame({ ...ENTRY }, <Entry about={about} mine={false} />),
  menu: (props) => frame({ ...plain, fill: C.black, border: C.orange, borderWidth: 2, enter: "none", exit: "none", pt: (typeof props.pad === "number" ? props.pad : 7) + MENU_HEAD }, <Matrix />),
  popover: () =>
    frame(
      { ...plain, fill: "#070605", border: C.orange, borderWidth: 2, enter: "none", exit: "none" },
      <>
        <Flash color={C.orange} />
      </>,
    ),
  dialog: () =>
    frame(
      { ...plain, fill: C.panel, border: C.orange, borderWidth: 2, enter: "none", exit: "none" },
      <>
        <Ticks len={14} width={2} out={0} />
        <Flash color={C.orange} />
      </>,
    ),
  "menu.item": (_props, { variant }) => (variant === "destructive" ? frame({ clip: 0 }, <Hazard />) : null),
  "toast.region": () => frame({ enter: "none", exit: "none" }),
  pill: (props, { variant }) =>
    variant === "danger"
      ? frame({ ...plain, clip: 0, border: C.redDim, hoverBorder: C.red, pb: (props.py ?? 6) + HAZARD_H - 1 }, <Hazard />)
      : variant === "primary"
        ? frame({ ...plain })
        : frame({ ...plain, fill: variant === "active" ? C.orangeDeep : C.well, border: variant === "active" ? C.orange : C.key, borderWidth: 1.5, hoverFill: C.orangeDeep }),
  toast: (props, { variant = "default", about }) => frame({ ...plain, fill: C.black, border: TOAST_TONE[variant] ?? C.orange, borderWidth: 2, enter: "none", exit: "none", clip: 0, pt: (props.py ?? 15) + PLATE_HEAD - 4 }, <Plate variant={variant} title={about?.name} detail={about?.detail} />),
  button: (_props, { variant }) => (variant === "primary" ? frame({ ...plain, border: C.orange }) : variant === "ghost" ? frame({ ...plain }) : frame({ ...plain, fill: C.panelUp, border: C.key, borderWidth: 1.5 })),
};
