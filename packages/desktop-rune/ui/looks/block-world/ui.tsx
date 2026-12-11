import type { ThemeColors } from "@stella/theme";
import type { BoxProps, Loop, Shadow } from "../../rune";
import { font } from "../../theme/scale";
import type { Tokens } from "../../theme/tokens";
import type { ElementStyler, LookDefinition, SurfaceFrame, SurfaceStyler } from "../types";

export const PIXEL = "Jersey 10";
/** The pixel face's own sizes: one and two points to the font's pixel. */
export const LABEL = 18.667;
export const TITLE = 37.333;

/** A panel material: its face, the lit and shaded edges of its bevel, and its outline. */
export type Mat = { face: string; hi: string; lo: string; edge: string };
export type Mats = { stone: Mat; socket: Mat; paper: Mat; wood: Mat; grass: Mat; gold: Mat; ember: Mat; shadow: string; glint: string; ink: string; tag: string; select: string };

const DAY: Mats = {
  stone: { face: "#d8d4ca", hi: "#f7f4ec", lo: "#a19c90", edge: "#2b2733" },
  socket: { face: "#bcb7ab", hi: "#8d887d", lo: "#ebe7dd", edge: "#2b2733" },
  paper: { face: "#f2e7cc", hi: "#fdf7e6", lo: "#cdbb93", edge: "#4a3a26" },
  wood: { face: "#8a5c32", hi: "#b07d48", lo: "#63401f", edge: "#2a1a0c" },
  grass: { face: "#3f8f38", hi: "#6fc058", lo: "#286627", edge: "#11260e" },
  gold: { face: "#e6b33c", hi: "#fbe08a", lo: "#a9781c", edge: "#3a2606" },
  ember: { face: "#c2473a", hi: "#e77c66", lo: "#8a2a24", edge: "#2f0c0a" },
  shadow: "#1b182466",
  glint: "#ffffff38",
  ink: "#2b2733",
  tag: "#2b2733",
  select: "#ffffff",
};
const DUSK: Mats = {
  stone: { face: "#3b3a54", hi: "#5e5c7e", lo: "#232234", edge: "#090811" },
  socket: { face: "#242335", hi: "#14131d", lo: "#45435f", edge: "#090811" },
  paper: { face: "#2b2a3d", hi: "#454360", lo: "#1b1a29", edge: "#090811" },
  wood: { face: "#6b4526", hi: "#8d6038", lo: "#472c16", edge: "#140b04" },
  grass: { face: "#3a8734", hi: "#63b854", lo: "#255c24", edge: "#0a1c08" },
  gold: { face: "#d9a733", hi: "#f6d77a", lo: "#96691a", edge: "#241703" },
  ember: { face: "#b84236", hi: "#e0725d", lo: "#7c241f", edge: "#210706" },
  shadow: "#00000080",
  glint: "#ffffff24",
  ink: "#f6f3ea",
  tag: "#14131d",
  select: "#f6f3ea",
};
export const mats = (t: Tokens) => (t.dark ? DUSK : DAY);

export const PALETTE: Record<"light" | "dark", ThemeColors> = {
  light: {
    background: "#d8d4ca",
    backgroundWeak: "#cbc6ba",
    backgroundStrong: "#e9e5dc",
    foreground: "#332d3a",
    foregroundWeak: "#453e4b",
    foregroundStrong: "#1a1620",
    primary: "#2f7d32",
    primaryForeground: "#ffffff",
    success: "#2f7d32",
    warning: "#9a5b00",
    error: "#b3261e",
    info: "#2759a8",
    interactive: "#2a6f2d",
    border: "#8e897d",
    borderWeak: "#b4afa3",
    borderStrong: "#2b2733",
    card: "#e9e5dc",
    cardForeground: "#1a1620",
    muted: "#cbc6ba",
    mutedForeground: "#453e4b",
    accent: "#e6b33c",
    accentForeground: "#2a1f00",
  },
  dark: {
    background: "#3b3a54",
    backgroundWeak: "#2f2e44",
    backgroundStrong: "#454461",
    foreground: "#dcd8e6",
    foregroundWeak: "#bcb7ca",
    foregroundStrong: "#f6f3ea",
    primary: "#58b34a",
    primaryForeground: "#0b1d09",
    success: "#62c053",
    warning: "#e8b33a",
    error: "#f27466",
    info: "#74adf2",
    interactive: "#74cf63",
    border: "#4d4b67",
    borderWeak: "#3b3a52",
    borderStrong: "#6d6b8c",
    card: "#34334a",
    cardForeground: "#f6f3ea",
    muted: "#34334a",
    mutedForeground: "#bcb7ca",
    accent: "#f0c04a",
    accentForeground: "#2a1f00",
  },
};

type Cut = { x: number; y: number; blur: number; spread: number; color: string; inset: boolean };
export const hard = (x: number, y: number, color: string): Cut => ({ x, y, blur: 0, spread: 0, color, inset: false });
const inset = (x: number, y: number, color: string): Cut => ({ x, y, blur: 0, spread: 0, color, inset: true });
/** The bevel any plain box can carry: lit from the top left, two points deep. */
const bevel = (m: Mat): Cut[] => [inset(2, 2, m.hi), inset(-2, -2, m.lo)];

export function tokens(t: Tokens): Tokens {
  const m = mats(t);
  const drop = [hard(0, 4, m.shadow)];
  const flat = { angle: 180, stops: [[0, m.stone.face], [1, m.stone.face]] as [number, string][] };
  return {
    ...t,
    material: { solid: true, contrast: false },
    c: {
      ...t.c,
      chatUserBubbleFill: m.wood.face,
      chatUserBubbleText: "#fff3dc",
      chatAssistantBubbleFillTop: m.paper.face,
      chatAssistantBubbleFillBottom: m.paper.face,
      chatAssistantBubbleText: t.dark ? "#ece8f2" : "#2a2230",
      textWeak: t.dark ? "#c6c1d4" : "#2f2a35",
      textWeaker: t.dark ? "#b5b0c5" : "#3a343f",
      textMuted: t.dark ? "#b5b0c5" : "#453e4b",
    },
    shadow: {
      ...t.shadow,
      subtle: [],
      sm: [hard(0, 2, m.shadow)],
      md: drop,
      lg: drop,
      xl: [hard(0, 6, m.shadow)],
      overlay: drop,
      overlayDrop: drop,
      focusRing: [{ x: 0, y: 0, blur: 0, spread: 2, color: m.gold.face, inset: false }],
    },
    gradient: { ...t.gradient, overlay: flat, glass: flat, panel: flat, assistantBubble: { angle: 180, stops: [[0, m.paper.face], [1, m.paper.face]] } },
  };
}

type PlateOptions = { sunk?: boolean; hover?: boolean; lift?: number; grain?: "planks" | "lines" };

/**
 * A panel as this world builds them: a two-point outline with stepped corners, a face, and a bevel
 * lit from the top left. `sunk` turns the bevel inside out (a slot something sits in).
 */
export function Plate({ m, shade, glint, sunk, hover, lift = 4, grain }: PlateOptions & { m: Mat; shade: string; glint: string }) {
  const lit = sunk ? m.lo : m.hi;
  const dim = sunk ? m.hi : m.lo;
  return (
    <>
      <box noLook inert absolute={{ left: 2, right: 2, top: 0, bottom: 0 }} fill={m.edge} shadows={lift ? [hard(0, lift, shade)] : undefined} />
      <box noLook inert absolute={{ left: 0, right: 0, top: 2, bottom: 2 }} fill={m.edge} />
      <box noLook inert absolute={{ left: 2, right: 2, top: 2, bottom: 2 }} fill={m.face} />
      <box noLook inert absolute={{ left: 4, right: 4, top: 2 }} h={2} fill={lit} />
      <box noLook inert absolute={{ left: 2, top: 4, bottom: 4 }} w={2} fill={lit} />
      <box noLook inert absolute={{ left: 4, right: 4, bottom: 2 }} h={2} fill={dim} />
      <box noLook inert absolute={{ right: 2, top: 4, bottom: 4 }} w={2} fill={dim} />
      <box noLook inert absolute={{ left: 2, top: 2 }} w={2} h={2} fill={m.edge} />
      <box noLook inert absolute={{ right: 2, top: 2 }} w={2} h={2} fill={m.edge} />
      <box noLook inert absolute={{ left: 2, bottom: 2 }} w={2} h={2} fill={m.edge} />
      <box noLook inert absolute={{ right: 2, bottom: 2 }} w={2} h={2} fill={m.edge} />
      {grain === "planks" ? (
        <>
          <col noLook inert absolute={{ left: 4, right: 4, top: 0, bottom: 0 }} justify="center">
            <box noLook w="full" h={2} fill={m.lo} opacity={0.55} />
          </col>
          <box noLook inert absolute={{ left: 10, top: 8 }} w={2} h={2} fill={m.lo} />
          <box noLook inert absolute={{ right: 10, bottom: 8 }} w={2} h={2} fill={m.lo} />
        </>
      ) : null}
      {hover ? <box noLook inert absolute={{ left: 4, right: 4, top: 4, bottom: 4 }} fill={glint} hoverOpacity={[0, 1]} /> : null}
    </>
  );
}

const BARE: BoxProps = { fill: undefined, fx: undefined, border: undefined, borderWidth: 0, radius: 0, corners: undefined, gradient: undefined, shadows: undefined, shadow: undefined, backdropBlur: undefined, hoverFill: undefined, pressFill: undefined, hover: undefined, press: undefined };
const SINK = { pressScale: 0.94, pressMotion: { down: { dur: 0.04 }, up: { dur: 0.08 } } } as const;

const plate =
  (pick: (m: Mats, variant?: string) => Mat, options: PlateOptions & { press?: boolean } = {}): SurfaceStyler =>
  (props, { t, variant }) => {
    const m = mats(t);
    const frame: SurfaceFrame = {
      props: { ...BARE, ...(options.press ? { ...SINK, hoverGroup: true } : null), ...(props.clip === undefined ? null : { clip: 0 }) },
      under: <Plate m={pick(m, variant)} shade={m.shadow} glint={m.glint} sunk={options.sunk} hover={options.hover ?? options.press} lift={options.lift} grain={options.grain} />,
    };
    return frame;
  };

const TOAST_SLIDE: Loop = {
  kind: "sequence",
  period: 0.4,
  times: 1,
  ease: "step",
  frames: [
    { at: 0, y: -44 },
    { at: 0.25, y: -28 },
    { at: 0.5, y: -12 },
    { at: 0.75, y: 4 },
    { at: 0.9, y: 0 },
    { at: 1, y: 0 },
  ],
};

const TONE: Record<string, keyof Pick<Mats, "grass" | "ember" | "gold" | "stone">> = { success: "grass", error: "ember", loading: "gold", default: "gold" };

export const surfaces: NonNullable<LookDefinition["surfaces"]> = {
  "topbar.capsule": plate((m) => m.stone),
  "topbar.stella": plate((m) => m.socket, { sunk: true, press: true, lift: 0 }),
  rail: plate((m) => m.stone),
  composer: plate((m) => m.stone),
  "composer.control": plate((m, variant) => (variant === "send" ? m.grass : m.socket), { press: true, lift: 0 }),
  chip: plate((m) => m.stone, { press: true }),
  "bubble.user": plate((m) => m.wood, { grain: "planks", lift: 4 }),
  "bubble.assistant": plate((m) => m.paper),
  menu: plate((m) => m.stone),
  popover: plate((m) => m.stone),
  dialog: plate((m) => m.stone, { lift: 6 }),
  button: plate((m, variant) => (variant === "primary" ? m.grass : variant === "ghost" ? m.stone : m.socket), { press: true, lift: 2 }),
  pill: plate((m, variant) => (variant === "primary" ? m.grass : variant === "danger" ? m.ember : variant === "active" ? m.gold : m.socket), { press: true, lift: 2 }),
  "topbar.button": (props, { t }) => {
    const m = mats(t);
    return { props: { radius: 0, hover: m.glint, ...SINK, ...(props.fill === undefined ? null : { fill: m.socket.face, shadows: [inset(2, 2, m.socket.hi), inset(-2, -2, m.socket.lo)] }) } };
  },
  "menu.item": (_, { t }) => {
    const m = mats(t);
    return {
      props: { radius: 0, hover: m.socket.face, hoverGroup: true },
      over: <box noLook inert absolute={{ left: 0, right: 0, top: 0, bottom: 0 }} border={m.select} borderWidth={2} hoverOpacity={[0, 1]} />,
    };
  },
  toast: (_, { t, variant }) => {
    const m = mats(t);
    const tone = m[TONE[variant ?? "default"] ?? "gold"];
    return {
      props: { ...BARE, loop: TOAST_SLIDE, pl: 30 },
      under: (
        <>
          <Plate m={m.stone} shade={m.shadow} glint={m.glint} lift={4} />
          <col noLook inert absolute={{ left: 10, top: 0, bottom: 0 }} justify="center">
            <box noLook w={14} h={14} fill={tone.face} border={tone.edge} borderWidth={2} shadows={bevel(tone)} />
          </col>
        </>
      ),
    };
  },
};

const SQUARED = new WeakMap<object, object>();

/** A markdown style with every corner squared, the same object back for the same style. */
function squared(style: object): object {
  const known = SQUARED.get(style);
  if (known) return known;
  const next: Record<string, unknown> = { ...style };
  for (const key in next) {
    const value = next[key];
    if (typeof value === "number" && (key === "radius" || key.endsWith("Radius"))) next[key] = 0;
    else if (value && typeof value === "object" && !Array.isArray(value)) next[key] = squared(value);
  }
  SQUARED.set(style, next);
  SQUARED.set(next, next);
  return next;
}

/** Text that is read rather than glanced at: it closes like a sentence. */
const SENTENCE = /[.?!]$/;
const COVERED = /^[ -~ -ſ–—‘-‚“-„•…€←-↓]*$/;

export function styler(t: Tokens): ElementStyler {
  const m = mats(t);
  const focus = { width: 2, offset: 2, color: m.gold.face, radius: 0 };
  const sink = SINK.pressMotion;
  const sheet = [inset(4, 4, m.stone.hi), inset(-4, -4, m.stone.lo), hard(0, 6, m.shadow)];
  return (type, props) => {
    if (typeof props.radius === "number" && props.radius !== 0) props.radius = 0;
    if (props.corners) props.corners = undefined;
    if (props.focusRing) props.focusRing = focus;
    const shadows = props.shadows as Shadow[] | undefined;
    if (shadows && shadows.length) {
      for (let i = 0; i < shadows.length; i++) {
        if ((shadows[i]!.blur ?? 0) !== 0) {
          props.shadows = shadows.some((s) => !s.inset && (s.y ?? 0) > 1) ? [hard(0, 4, m.shadow)] : undefined;
          break;
        }
      }
    }
    if (props.onPress && props.pressScale === undefined) {
      props.pressScale = 0.96;
      props.pressMotion = sink;
    }
    if (typeof props.clip === "number" && props.clip > 0) props.clip = 0;
    if (props.role === "dialog" && typeof props.fill === "string") {
      props.border = m.stone.edge;
      props.borderWidth = 2;
      props.shadows = sheet;
    }
    if (type === "markdown") {
      if (props.mdStyle) props.mdStyle = squared(props.mdStyle);
      if (props.imageRadius) props.imageRadius = 0;
      return;
    }
    if (type === "text") {
      if (props.family === PIXEL || props.mono) return;
      const weight = (props.weight as number | undefined) ?? 400;
      const size = (props.size as number | undefined) ?? 13;
      const content = props.content;
      const reads = props.spans || typeof content !== "string" || content.length > 64 || !COVERED.test(content) || (weight < 500 && (size >= 14.5 || SENTENCE.test(content)));
      if (reads || size < 11) {
        if (props.family && props.family !== font.mono) props.family = font.sans;
        return;
      }
      if (size >= 20) {
        props.family = PIXEL;
        props.size = TITLE;
        props.lineHeight = TITLE;
        props.weight = 400;
      } else {
        props.family = PIXEL;
        props.size = LABEL;
        if (typeof props.lineHeight === "number" && props.lineHeight < LABEL) props.lineHeight = LABEL;
        props.weight = 400;
        props.tracking = 0;
      }
    }
  };
}
