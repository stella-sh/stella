import type { Gradient, Tokens } from "../../theme";
import type { ElementStyler, LookDefinition } from "../types";
import { EmptyChat } from "./EmptyChat";
import face from "./island-round.ttf";
import { PALETTE, PAPER } from "./palette";
import { BLOOM, SQUASH, kit } from "./paper";
import { Backdrop } from "./scene/Backdrop";
import { PhoneBar, PhoneRoom, Places } from "./Phone";
import { PHONE, TILE_OF, phoneMode } from "./handset";
import { surfaces } from "./surfaces";

const flat = (color: string): Gradient => ({ angle: 180, stops: [[0, color], [1, color]] });
const tinted = (y: number, blur: number, color: string, spread = 0) => ({ x: 0, y, blur, spread, color });

/** Every surface is cream paper with brown ink; shadows are warm, never grey. */
function tokens(t: Tokens): Tokens {
  const p = t.dark ? PAPER.dark : PAPER.light;
  const ring = { x: 0, y: 0, blur: 0, spread: 1.5, color: p.lip };
  const edge = [ring, { x: 0, y: 2.5, blur: 0, spread: 1.5, color: p.lip }];
  return {
    ...t,
    material: { solid: true, contrast: false },
    c: {
      ...t.c,
      textWeak: p.inkSoft,
      textWeaker: p.inkFaint,
      textMuted: p.inkSoft,
      overlaySurface: p.cream,
      overlayTop: p.cream,
      overlayBottom: p.cream,
      glassTop: p.cream,
      glassBottom: p.cream,
      panelSurfaceBg: p.cream,
      panelSurfaceBgTop: p.cream,
      panelSurfaceBgBottom: p.cream,
      panelSurfaceBorder: p.lip,
      panelSurfaceBorderHover: p.stitch,
      panelSurfaceHighlight: "#00000000",
      chatUserBubbleFill: p.mint,
      chatUserBubbleText: p.mintInk,
      chatAssistantBubbleFillTop: p.cream,
      chatAssistantBubbleFillBottom: p.cream,
      chatAssistantBubbleText: p.ink,
      menuHighlight: p.pick,
      scrim: t.dark ? "#0B0D2A99" : "#5B433055",
    },
    shadow: {
      ...t.shadow,
      subtle: [tinted(1, 2, p.shade)],
      sm: [tinted(2, 5, p.shade)],
      md: [tinted(4, 12, p.shade, -1)],
      lg: [tinted(10, 26, p.shadeDeep, -4)],
      xl: [tinted(22, 52, p.shadeDeep, -8)],
      xsBorder: edge,
      xsBorderFocus: [...edge, ...t.shadow.focusRing],
      overlay: [tinted(3, 0, p.lip), tinted(14, 30, p.shadeDeep, -6)],
      overlayDrop: [tinted(10, 24, p.shadeDeep, -8)],
    },
    gradient: { overlay: flat(p.cream), glass: flat(p.cream), panel: flat(p.cream), assistantBubble: flat(p.cream) },
  };
}

type Restated = Record<string, unknown>;
const restate = (make: (t: Tokens, base: Restated) => Restated) => <M,>(t: Tokens, base: M): M => make(t, base as Restated) as M;

const materials: NonNullable<LookDefinition["materials"]> = {
  chrome: restate((t, base) => {
    const { p, lipSmall } = kit(t);
    const cream = { fill: p.cream, border: p.lip, shadows: lipSmall };
    return { ...base, controls: cream, composer: { fill: p.cream, border: p.lip }, composerInset: { fill: p.tiles[0], shadows: kit(t).tileLips[0] }, clear: cream, hairline: p.stitch, sheen: undefined };
  }),
  legible: restate((t, base) => ({ ...base, fx: undefined, fill: kit(t).p.cream, border: kit(t).p.lip })),
  menu: restate((t, base) => {
    const { p, stitched } = kit(t);
    return { ...base, fx: undefined, morph: undefined, morphReplace: undefined, fill: p.cream, border: p.stitch, shadows: stitched, enter: BLOOM, pill: p.pick };
  }),
  dialog: restate((t, base) => {
    const { p, sheet } = kit(t);
    return { ...base, fx: undefined, fill: p.cream, border: p.lip, shadows: sheet, enter: { scale: 0.86, dur: 0.42, bounce: 0.4 } };
  }),
  panel: restate((t, base) => ({ ...base, gradient: flat(kit(t).p.cream), border: kit(t).p.lip, hoverBorder: kit(t).p.stitch, shadows: [] })),
  composerShell: restate((t, base) => ({ ...base, gradient: flat(kit(t).p.cream), border: kit(t).p.lip, hoverBorder: kit(t).p.stitch, shadows: [] })),
  previewCard: restate((t, base) => {
    const { p, lip } = kit(t);
    return { ...base, fill: p.cream, gradient: flat(p.cream), border: p.lip, shadows: lip };
  }),
  pill: restate((t, base) => {
    const { p } = kit(t);
    return { ...base, text: p.mintInk, icon: p.mintInk, border: p.mintLip, fill: p.mint, hoverBorder: p.teal, hoverFill: p.mint };
  }),
};

/** The conversation keeps to a column beside the phone, and the island has the rest of the window. */
const STAGE_W = 784;
const SKIPPED = new Set(["markdown", "icon", "vector", "image"]);
const FACE = "Island Round";
const keepsFace = (family: string) => family === FACE || family === "mono" || family === "system-mono" || family.includes("Mono");

/** Everything nobody listed: softer corners, a springy press, and stitched seams on floating panels. */
function styler(t: Tokens): ElementStyler {
  const { p, lipSmall } = kit(t);
  return (type, props) => {
    if (SKIPPED.has(type)) return;
    if (type === "text" || type === "input") {
      const family = props.family;
      if (typeof family === "string" && props.mono !== true && !keepsFace(family)) props.family = FACE;
      return;
    }
    const id = props.id;
    const anchor = props.anchor as { to?: unknown } | undefined;
    if (anchor !== undefined && typeof anchor.to === "string" && (anchor.to in TILE_OF || anchor.to === "shell-topbar-stella-bubble") && phoneMode() === "phone") {
      props.anchor = { to: PHONE.id, side: "right", align: "start", gap: 16 };
    } else if (anchor !== undefined && typeof anchor.to === "string" && anchor.to.startsWith("left-rail-btn-")) {
      props.anchor = { to: anchor.to, side: "bottom", align: "start", gap: 14 };
    }
    if ((id === "workspace-stage" || id === "file-viewer-docked") && phoneMode() === "phone") {
      const at = props.absolute as { left?: number; right?: number } | undefined;
      if (at?.left !== undefined && at.right !== undefined) props.absolute = { ...at, left: PHONE.x + PHONE.w + 16 };
      return;
    }
    if (id === "connect-plan-note") {
      props.w = undefined;
      props.fill = p.cream;
      props.radius = 17;
      props.pl = 14;
      props.pr = 6;
      props.py = 4;
      props.shadows = lipSmall;
      return;
    }
    const r = props.radius;
    if (props.role === "switch") props.radius = 8;
    else if (typeof r === "number" && r >= 2 && r <= 12) {
      const soft = r + (r < 5 ? 3 : 5);
      props.radius = soft;
      if (props.clip === r) props.clip = soft;
    }
    if (props.anchor !== undefined && props.role === "dialog" && props.fill === p.cream) {
      props.border = p.stitch;
      props.borderWidth = 1.5;
      props.borderDash = 5;
    }
    if (props.pressScale !== undefined || props.role === "button") {
      if (props.pressMotion === undefined) props.pressMotion = SQUASH;
      const h = props.h;
      if (typeof h === "number" && h <= 44) props.pressScale = Math.min((props.pressScale as number | undefined) ?? 1, 0.92);
    }
  };
}

const look: LookDefinition = {
  id: "cozy-island",
  modes: ["light", "dark"],
  palette: PALETTE,
  fonts: { files: [face], sans: FACE },
  tokens,
  materials,
  styler,
  surfaces,
  Backdrop,
  EmptyChat,
  Dock: PhoneRoom,
  layout: {
    places: (places) => <Places places={places} />,
    topBar: (parts) => <PhoneBar {...parts} />,
    topBarFrame: { absolute: { left: 0, top: 0, right: 0 }, h: 0 },
    stage: { maxW: STAGE_W },
    chat: { maxW: STAGE_W - 48, composerMaxW: STAGE_W, composer: "box" },
  },
};

export default look;
