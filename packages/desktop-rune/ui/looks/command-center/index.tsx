import type { ThemeColors } from "@stella/theme";
import type { LookDefinition } from "../types";
import display from "./ops-display.ttf";
import kanji from "./ops-kanji.ttf";
import text from "./ops-text.ttf";
import title from "./ops-title.ttf";
import { surfaces } from "./frames";
import { EndDock, FootBand, Keys, StartDock, TopDock } from "./docks";
import { DECK, DECK_RULE, HEAD, STRIP, bayColumn, deckTop } from "./grid";
import { AwaitingDirective, Overlay } from "./overlay";
import { C, MONO, TEXT } from "./palette";
import { Scene } from "./scene";
import { StatusStrip } from "./strip";

const dark: ThemeColors = {
  background: C.black,
  backgroundWeak: C.panel,
  backgroundStrong: "#000000",
  foreground: C.text,
  foregroundWeak: C.textWeak,
  foregroundStrong: "#FFFFFF",
  primary: C.orange,
  primaryForeground: "#0A0500",
  success: C.green,
  warning: C.amber,
  error: C.red,
  info: C.cyan,
  interactive: C.amber,
  border: C.rule,
  borderWeak: C.ruleDim,
  borderStrong: C.key,
  card: C.panel,
  cardForeground: C.text,
  muted: C.panelUp,
  mutedForeground: C.textWeak,
  accent: C.orangeDeep,
  accentForeground: C.orange,
  gradientAnchor: C.black,
};

type Font = { size: number; weight?: number; lineHeight?: number; family?: string; tracking?: number };
type MarkdownLook = { body?: Font; codeBlockFont?: Font; codeLineNumbers?: { font: Font; color: string; width: number; gap: number }; tableFont?: Font; codeFrame?: { inside?: object }; syntax?: object };
const markdownLooks = new WeakMap<MarkdownLook, MarkdownLook>();
const BODY = 14.8;

/** The app's Markdown style as the log sets it: the reading face at its own measure, links in gold on a rule, and a code listing as a readout well with its language on the bar. */
function logged(style: MarkdownLook): MarkdownLook {
  let mine = markdownLooks.get(style);
  if (!mine) {
    const body = style.body && { ...style.body, size: BODY, lineHeight: Math.round(BODY * 1.62 * 100) / 100, family: TEXT };
    mine = {
      ...style,
      body,
      tableFont: style.tableFont && { ...style.tableFont, size: 13.5, family: TEXT },
      link: C.amber,
      linkHover: "#FFD070",
      linkUnderline: C.orange,
      inlineCodeBg: C.panelUp,
      inlineCodeText: C.orangeHot,
      codeBlockFont: style.codeBlockFont && { ...style.codeBlockFont, size: 12.2, lineHeight: 19.3, family: MONO },
      codeLineNumbers: style.codeLineNumbers && { ...style.codeLineNumbers, color: "#5E4E3E" },
      syntax: { keyword: C.orangeHot, string: C.green, number: "#F472B6", comment: "#7D6E5D", type: C.cyan, function: C.amber, property: "#E8DFD1", inserted: C.green, deleted: C.red },
      quote: [C.orange, 2, 12, "#C9BFB0"],
      rule: C.rule,
      syntaxHighlight: true,
      codeFrame: style.codeFrame && {
        ...style.codeFrame,
        label: "#B8722E",
        labelSize: 10.5,
        labelFamily: MONO,
        labelHeight: 18,
        labelGap: 8,
        actionColor: C.orange,
        actionHover: C.amber,
        actionsOnHover: false,
        actionsRadius: 0,
        actionsFill: C.panelUp,
        inside: { ...style.codeFrame.inside, fill: C.black, border: C.rule, radius: 0 },
      },
    } as MarkdownLook;
    markdownLooks.set(style, mine);
  }
  return mine;
}

/** Command Center: Stella as an operations console, whose display and plates show what Stella is really doing and react to it. */
const look: LookDefinition = {
  id: "command-center",
  modes: ["dark"],
  palette: { dark },
  tokens: (t) => ({
    ...t,
    material: { solid: true, contrast: false },
    c: {
      ...t.c,
      chatUserBubbleFill: C.panel,
      chatUserBubbleText: C.text,
      chatAssistantBubbleFillTop: C.panel,
      chatAssistantBubbleFillBottom: C.panel,
      chatAssistantBubbleText: C.text,
      menuHighlight: C.orangeDeep,
      ghostHover: C.orangeDeep,
      scrim: "rgba(0,0,0,0.62)",
    },
  }),
  materials: {
    menu: (_t, base) => ({ ...base, enter: "none", morph: undefined, morphReplace: undefined, pill: "#3A2109" }),
    dialog: (_t, base) => ({ ...base, enter: "none", exit: "none" }),
  },
  fonts: { files: [display, title, kanji, text], sans: TEXT },
  styler: () => (type, props) => {
    if (type === "markdown" && props.mdStyle) props.mdStyle = logged(props.mdStyle as MarkdownLook);
    if (props.radius) props.radius = 0;
    if (props.corners) props.corners = undefined;
    if (props.clip) props.clip = 0;
  },
  surfaces,
  Backdrop: Scene,
  Overlay,
  EmptyChat: AwaitingDirective,
  Dock: StartDock,
  layout: {
    topBar: (parts) => <StatusStrip {...parts} />,
    topBarFrame: { fixed: true, absolute: { left: 0, top: 0, right: 0 }, h: STRIP, windowDrag: true },
    docks: { top: TopDock, end: EndDock, bottom: FootBand },
    stage: { mt: HEAD, h: undefined, selfAlign: "stretch", clip: 0, fill: C.panel },
    chat: { maxW: 768, composerMaxW: 752, composerPadX: 24, composerGround: { fill: "#060504", border: C.orange, borderSides: [2, 0, 0, 0], pt: 14, pb: 16 } },
    places: (places) => <Keys places={places} />,
    viewerFrame: (w, h) => {
      const bay = bayColumn(w);
      return bay ? { top: deckTop(w, h), start: w - bay + 6, end: 0, bottom: DECK + DECK_RULE, bay: true } : { top: deckTop(w, h) + HEAD };
    },
    placePanels: { side: "top", align: "start", gap: 10 },
  },
};

export default look;
