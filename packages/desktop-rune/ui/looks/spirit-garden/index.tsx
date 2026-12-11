import { font } from "../../theme/scale";
import { systemFontFamily } from "../../theme/system-font";
import type { Tokens } from "../../theme/tokens";
import type { ElementStyler, LookDefinition } from "../types";
import { Backdrop } from "./Backdrop";
import { EmptyChat } from "./EmptyChat";
import { Places, stance, TopBar } from "./hangings";
import face from "./kiwi-maru.ttf";
import { PAPER_DAY, PAPER_NIGHT } from "./palette";
import { cast, inks, surfaces, tooth } from "./surfaces";
import { FACE, voice } from "./text";

/** Nothing in the garden hurries: a press sinks and comes back like a leaf settling. */
const SETTLE = { down: { dur: 0.22, bounce: 0 }, up: { dur: 0.5, bounce: 0 } };

function tokens(t: Tokens): Tokens {
  const ink = inks(t);
  const flat = { angle: 180, stops: [[0, ink.paper], [1, ink.paper]] as [number, string][] };
  return {
    ...t,
    material: { solid: true, contrast: false },
    c: { ...t.c, chatUserBubbleFill: ink.sage, chatUserBubbleText: t.c.textStrong, chatAssistantBubbleFillTop: ink.paper, chatAssistantBubbleFillBottom: ink.paper, chatAssistantBubbleText: t.colors.foreground, menuHighlight: ink.paperWarm },
    gradient: { ...t.gradient, assistantBubble: flat },
    shadow: { ...t.shadow, subtle: cast(ink, t.dark, 1), sm: cast(ink, t.dark, 1), md: cast(ink, t.dark, 2), lg: cast(ink, t.dark, 3), xl: cast(ink, t.dark, 3) },
  };
}

const headed = new WeakMap<object, object>();

/** The reply's own style with its headings set in the display face. */
function withHeadings(style: Record<string, unknown>): object {
  const kept = headed.get(style);
  if (kept) return kept;
  const made = voice.display && Array.isArray(style.headings) ? { ...style, headings: style.headings.map((heading: object) => ({ ...heading, family: FACE, weight: 500 })) } : style;
  headed.set(style, made);
  return made;
}

const APP_FACES = new Set(["sans", font.sans, font.display, systemFontFamily()]);

/** From the stone lantern, Stella's progress opens upward, clear of the composer. */
const RISES = { to: "shell-topbar-stella-bubble", side: "top", align: "start", gap: 10 };

const styler = (t: Tokens): ElementStyler => (type, props) => {
  if (type === "markdown" && props.mdStyle && typeof props.mdStyle === "object") props.mdStyle = withHeadings(props.mdStyle as Record<string, unknown>);
  if (type === "text") {
    const weight = typeof props.weight === "number" ? props.weight : 400;
    const size = typeof props.size === "number" ? props.size : 14;
    if (voice.display && !props.mono && (props.family === undefined || APP_FACES.has(props.family as string)) && (weight >= 600 || size >= 17)) {
      props.family = FACE;
      props.weight = 500;
    }
  }
  if (props.id === "toast-status-rail") props.opacity = 0;
  if (props.id === "shell-topbar-stella-menu" && stance.lantern) props.anchor = RISES;
  if (props.id === "connect-plan-note") {
    const ink = inks(t);
    Object.assign(props, { w: undefined, fill: ink.paper, fx: tooth(ink, t.dark, 17), radius: 11, border: ink.line, borderWidth: 1, pl: 14, pr: 6, py: 4, shadows: cast(ink, t.dark, 1) });
  }
  if (props.pressMotion !== undefined || props.pressScale !== undefined) props.pressMotion = SETTLE;
};

/** Spirit Garden: a painted garden on a summer afternoon, and the same garden at night. */
const look: LookDefinition = {
  id: "spirit-garden",
  modes: ["light", "dark"],
  palette: { light: PAPER_DAY, dark: PAPER_NIGHT },
  flat: true,
  tokens,
  fonts: { files: [face] },
  styler,
  surfaces,
  Backdrop,
  EmptyChat,
  layout: {
    places: (places) => <Places places={places} />,
    placePanels: { side: "bottom", align: "start", gap: 12 },
    topBar: (parts) => <TopBar {...parts} />,
  },
};

export default look;
