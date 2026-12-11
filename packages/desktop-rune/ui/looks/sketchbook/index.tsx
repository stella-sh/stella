import { mixOklch } from "../../theme";
import { systemFontFamily } from "../../theme/system-font";
import type { Tokens } from "../../theme/tokens";
import type { ElementStyler, LookDefinition, SurfaceStyler } from "../types";
import caveat from "./caveat.ttf";
import playpen from "./playpen-sans.ttf";
import { Clipped } from "./Clipped";
import { Greeting } from "./Greeting";
import { Header } from "./Header";
import { Ink, Marker } from "./ink";
import { Margin } from "./Margin";
import { Sketch } from "./Margins";
import { MEASURE } from "./measures";
import { page, PALETTE } from "./page";
import { Paper } from "./Paper";
import { Strip, WritingLine } from "./Strip";
import { Tape } from "./Tape";

const TEXT = "Playpen Sans";
const HAND = "Caveat";

const flat = (color: string) => ({ angle: 180, stops: [[0, color], [1, color]] as [number, string][] });
const rgba = (hex: string, a: number) => `${hex}${Math.round(a * 255).toString(16).padStart(2, "0")}`;

/** A shadow as a pencil would lay it: a flat tone to one side, no blur. */
const pencilled = (t: Tokens, depth: number, strength: number) => [{ x: depth * 0.7, y: depth, blur: 0, spread: 0, color: rgba(t.dark ? "#000000" : "#4a4336", strength) }];

function tokens(t: Tokens): Tokens {
  const p = page(t);
  const marker = rgba(p.marker, t.dark ? 0.2 : 0.5);
  const soft = pencilled(t, 2, t.dark ? 0.5 : 0.16);
  const deep = pencilled(t, 5, t.dark ? 0.55 : 0.18);
  return {
    ...t,
    material: { solid: true, contrast: false },
    c: {
      ...t.c,
      chatUserBubbleFill: p.note,
      chatUserBubbleText: p.noteInk,
      chatAssistantBubbleFillTop: p.sheet,
      chatAssistantBubbleFillBottom: p.sheet,
      ghostHover: marker,
      ghostPress: rgba(p.marker, t.dark ? 0.3 : 0.7),
      menuHighlight: marker,
    },
    shadow: {
      ...t.shadow,
      subtle: [],
      sm: soft,
      md: soft,
      lg: deep,
      xl: deep,
      xsBorder: [{ x: 0, y: 0, blur: 0, spread: 1, color: t.c.border }],
      xsBorderFocus: [{ x: 0, y: 0, blur: 0, spread: 1, color: t.c.border }, ...t.shadow.focusRing],
      overlay: deep,
      overlayDrop: deep,
    },
    gradient: { overlay: flat(p.sheet), glass: flat(p.sheet), panel: flat(p.sheet), assistantBubble: flat(p.sheet) },
    vars: { ...t.vars, "--panel-surface-border": p.ink },
  };
}

/** What a teacher's pen leaves on a note: done, or not. */
const TICK = "M12 54Q26 62 36 84Q54 40 92 12";
const CROSS = "M18 16Q48 46 84 86M82 14Q54 46 16 84";

/** A note stuck to the page is smaller than the page. */
const NOTE_MAX_W = 560;

const BARE = { fx: undefined, fill: undefined, gradient: undefined, border: undefined, shadows: undefined, shadow: undefined } as const;

/** Paper gives under a finger and springs back. */
const PAPER_PRESS = { down: { dur: 0.09, bounce: 0 }, up: { dur: 0.42, bounce: 0.55 } };

const pill: SurfaceStyler = (props, { t }) => {
  const p = page(t);
  return {
    props: BARE,
    under: <Ink shape="pill" r={typeof props.radius === "number" ? props.radius : undefined} ink={p.ink} wash={p.sheet} hatch={p.pencil} depth={4} />,
  };
};

const round: SurfaceStyler = (_props, { t }) => {
  const p = page(t);
  return { props: BARE, under: <Ink shape="round" ink={p.ink} wash={p.sheet} hatch={p.pencil} depth={3} /> };
};

/** A control that sits on a sheet of its own (the clipped card, the strip): no frame, a swipe of marker under the pointer. */
const onSheet: SurfaceStyler = (_props, { t }) => {
  const p = page(t);
  return { props: { ...BARE, hoverFill: undefined, hoverGroup: true, pressScale: 0.92, pressMotion: PAPER_PRESS }, under: <Marker color={p.marker} opacity={p.markerOpacity} inset={3} /> };
};

const surfaces: LookDefinition["surfaces"] = {
  "topbar.capsule": (props, ctx) => (ctx.variant === "window" ? onSheet(props, ctx) : pill(props, ctx)),
  "topbar.stella": round,
  composer: (_props, { t }) => ({
    props: BARE,
    under: (
      <>
        <Strip p={page(t)} />
        <WritingLine p={page(t)} />
      </>
    ),
  }),
  "composer.control": (props, ctx) => {
    const p = page(ctx.t);
    switch (ctx.variant) {
      case "send":
        return {
          props: { fill: undefined, hoverFill: undefined, pressScale: 0.9, pressMotion: PAPER_PRESS },
          under: <Ink shape="round" ink={p.ink} wash={p.wash} shade={p.washShade} scribble={p.washShade} inset={0} />,
        };
      case "add":
        return { props: { ...BARE, pressScale: 0.9, pressMotion: PAPER_PRESS }, under: <Ink shape="round" ink={p.ink} weight={1.3} /> };
      case "tool":
        return { props: { hoverFill: undefined, fill: undefined, hoverGroup: true, pressScale: 0.9, pressMotion: PAPER_PRESS }, under: <Marker color={p.marker} opacity={p.markerOpacity} inset={3} /> };
      default:
        return round(props, ctx);
    }
  },
  chip: (props, { t }) => {
    const p = page(t);
    return {
      props: { ...BARE, hoverFill: undefined, focusFill: undefined, hoverBorder: undefined, pressScale: 0.95, pressMotion: PAPER_PRESS },
      under: (
        <>
          <Ink shape="pill" ink={p.ink} wash={p.sheet} weight={1.35} />
          <Marker color={p.marker} opacity={p.markerOpacity} inset={5} />
        </>
      ),
    };
  },
  "bubble.user": (_props, { t }) => {
    const p = page(t);
    return {
      props: { fill: undefined, radius: 3, maxW: NOTE_MAX_W },
      under: <Ink shape="box" ink={p.noteEdge} weight={t.dark ? 1.8 : 1.5} inset={t.dark ? 3 : 1} wash={p.note} hatch={p.pencil} depth={5} boil={0.75} />,
      over: <Tape color={p.tape} side="end" />,
    };
  },
  "bubble.assistant": () => ({ props: { fill: undefined, gradient: undefined, radius: 0, px: 0 } }),
  menu: (_props, { t }) => {
    const p = page(t);
    return { props: { ...BARE, radius: 4 }, under: <Ink shape="box" ink={p.ink} wash={p.sticky} hatch={p.pencil} depth={6} sketchIn /> };
  },
  popover: (_props, { t }) => {
    const p = page(t);
    return { props: { ...BARE, radius: 4 }, under: <Ink shape="box" ink={p.ink} wash={p.sheet} hatch={p.pencil} depth={6} sketchIn /> };
  },
  dialog: (_props, { t }) => {
    const p = page(t);
    return { props: { ...BARE, radius: 4, clip: undefined }, under: <Ink shape="box" ink={p.ink} weight={1.7} wash={p.sheet} hatch={p.pencil} depth={8} sketchIn />, over: <Tape color={p.tape} side="both" /> };
  },
  toast: (_props, { t, variant }) => {
    const p = page(t);
    const mark = variant === "success" ? TICK : variant === "error" ? CROSS : null;
    return {
      props: { ...BARE, radius: 4 },
      under: <Ink shape="box" ink={p.ink} wash={p.sticky} hatch={p.pencil} depth={5} sketchIn />,
      over: mark ? (
        <box absolute={{ right: -9, top: -13 }} inert noLook>
          <Sketch d={mark} size={26} page={p} ink={variant === "success" ? t.c.success : t.c.danger} weight={2.2} wait={260} />
        </box>
      ) : undefined,
    };
  },
  button: (props, { t, variant }) => {
    const p = page(t);
    const press = { pressScale: 0.95, pressMotion: PAPER_PRESS };
    if (variant === "ghost") return { props: press };
    const r = typeof props.radius === "number" ? props.radius : 8;
    if (variant === "primary") {
      return { props: { ...BARE, hover: undefined, press: undefined, ...press }, under: <Ink shape="pill" r={r} ink={p.ink} wash={p.wash} shade={p.washShade} scribble={p.washShade} weight={1.4} /> };
    }
    return {
      props: { ...BARE, hover: undefined, press: undefined, hoverGroup: true, ...press },
      under: (
        <>
          <Ink shape="pill" r={r} ink={p.ink} wash={p.sheet} weight={1.3} />
          <Marker color={p.marker} opacity={p.markerOpacity} inset={3} />
        </>
      ),
    };
  },
};

const lopsided = new Map<number, [number, number, number, number]>();
/** A corner radius as a hand rounds it: no two corners alike. */
function corners(r: number) {
  let c = lopsided.get(r);
  if (!c) lopsided.set(r, (c = [r * 1.4, r * 0.65, r * 1.2, r * 0.55]));
  return c;
}

type Written = {
  headings?: { size?: number }[];
  quote?: unknown[];
  codeFrame?: { inside?: object };
  tableFrame?: object;
};

/** A reply's markdown as it sits in the sketchbook: lettered headings, marker over inline code and selections, pencil rules. */
function written(from: Written, t: Tokens): object {
  const p = page(t);
  const marker = rgba(p.marker, t.dark ? 0.26 : 0.6);
  return {
    ...from,
    headings: from.headings?.map((h) => ({ ...h, family: HAND, weight: 700, size: Math.round((h.size ?? 16) * 1.3), tracking: 0 })),
    inlineCodeBg: marker,
    selection: rgba(p.marker, t.dark ? 0.38 : 0.75),
    linkUnderline: t.c.textInteractive,
    quoteRule: p.marker,
    quote: [p.marker, 4, 12, t.c.textWeak],
    rule: p.pencil,
    table: [rgba(p.pencil, 0.55), "#00000000"],
    tableRules: rgba(p.pencil, 0.55),
    tableHeaderRule: p.ink,
    tableHeaderRuleWidth: 1.5,
    codeFrame: from.codeFrame && { ...from.codeFrame, actionsFill: p.code, inside: { ...from.codeFrame.inside, fill: p.code, border: p.pencil, radius: 3 } },
    tableFrame: from.tableFrame && { ...from.tableFrame, actionsFill: p.sheet },
  };
}

const HOVERED = ["hover", "hoverFill", "press", "focusFill"] as const;

/**
 * The standard interface marks what is hovered, open or chosen with a faint tint of the text
 * colour; here each of those is a swipe of highlighter, heavier for what is chosen. A resting
 * fill that faint (a search field) stays pencil grey.
 */
function highlighter(t: Tokens): { hovered: Map<string, string>; chosen: Map<string, string> } {
  const p = page(t);
  const hovered = new Map<string, string>();
  const chosen = new Map<string, string>();
  for (let strength = 4; strength <= 16; strength += 0.5) {
    const tint = mixOklch(t.c.foreground, strength, "transparent");
    const heavy = strength > 7.5;
    const swipe = rgba(p.marker, t.dark ? (heavy ? 0.3 : 0.2) : heavy ? 0.72 : 0.5);
    hovered.set(tint, swipe);
    if (heavy) chosen.set(tint, swipe);
  }
  return { hovered, chosen };
}

function styler(t: Tokens): ElementStyler {
  const restyled = new WeakMap<object, object>();
  const swipes = highlighter(t);
  const system = systemFontFamily();
  return (type, props) => {
    if (props.family === system) props.family = undefined;
    if (type === "text") {
      const size = typeof props.size === "number" ? props.size : 0;
      if (props.family === "Mona Sans" || (props.family === undefined && !props.mono && size >= 17 && typeof props.weight === "number" && props.weight >= 600)) {
        props.family = HAND;
        props.weight = 700;
        props.size = Math.round(size * 1.28);
        props.tracking = 0;
      }
      return;
    }
    if (type === "markdown") {
      const style = props.mdStyle;
      if (style && typeof style === "object") {
        let mine = restyled.get(style);
        if (!mine) restyled.set(style, (mine = written(style as Written, t)));
        props.mdStyle = mine;
      }
      return;
    }
    if (type === "vector" || type === "icon" || type === "image") return;
    if (typeof props.fill === "string") {
      const swipe = swipes.chosen.get(props.fill);
      if (swipe) props.fill = swipe;
    }
    for (const key of HOVERED) {
      const tint = props[key];
      if (typeof tint === "string") {
        const swipe = swipes.hovered.get(tint);
        if (swipe) props[key] = swipe;
      }
    }
    const r = props.radius;
    if (typeof r === "number" && r >= 4 && r <= 28 && props.corners === undefined && props.clip === undefined) props.corners = corners(r);
    if (props.pressMotion === undefined && Array.isArray(props.on) && props.on.includes("press")) {
      props.pressMotion = PAPER_PRESS;
      if (props.pressScale === undefined && typeof props.h === "number" && props.h <= 64) props.pressScale = 0.96;
    }
  };
}

/** Sketchbook: a page in an illustrator's sketchbook, every line drawn by hand and still moving. */
const look: LookDefinition = {
  id: "sketchbook",
  modes: ["light", "dark"],
  palette: PALETTE,
  flat: true,
  tokens,
  fonts: { files: [playpen, caveat], sans: TEXT },
  materials: {
    chrome: (t, base) => {
      const p = page(t);
      const sheet = { fill: p.sheet, border: p.ink };
      return { ...base, controls: sheet, composer: sheet, composerInset: { fill: p.sheet, border: p.ink }, clear: sheet, hairline: p.pencil, sheen: undefined };
    },
    legible: (t, base) => ({ ...base, fx: undefined, fill: page(t).sheet, border: page(t).ink }),
    menu: (t, base) => ({ ...base, enter: { scale: 0.9, y: -4, dur: 0.26, bounce: 0.38 }, pill: rgba(page(t).marker, t.dark ? 0.22 : 0.55) }),
    dialog: (_t, base) => ({ ...base, enter: { scale: 0.94, y: 10, dur: 0.3, bounce: 0.3 }, exit: { scale: 0.97, opacity: 0, dur: 0.12 } }),
    panel: (t, base) => ({ ...base, gradient: flat(page(t).sheet), border: t.c.border, hoverBorder: t.c.borderStrong, shadows: [] }),
    previewCard: (t, base) => ({ ...base, fill: page(t).sheet, gradient: flat(page(t).sheet), border: page(t).ink, shadows: pencilled(t, 5, t.dark ? 0.55 : 0.18) }),
  },
  styler,
  surfaces,
  Backdrop: Paper,
  Dock: Margin,
  EmptyChat: Greeting,
  layout: {
    chat: { align: "start", maxW: MEASURE, composerMaxW: MEASURE },
    places: (places) => <Header places={places} />,
    placePanels: { side: "bottom", align: "start", gap: 12 },
    topBar: (parts) => <Clipped parts={parts} />,
    topBarFrame: { absolute: { left: 0, top: 0, right: 0 }, h: 0 },
  },
};

export default look;
