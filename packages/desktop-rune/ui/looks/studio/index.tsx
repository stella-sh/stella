import type { BoxProps } from "../../rune";
import type { LookDefinition, SurfaceStyler } from "../types";
import { Dock } from "./Dock";
import { StudioEmptyChat } from "./EmptyChat";
import { StudioTopBar } from "./TopBar";

/** Studio's corners: panels, controls and the small parts inside them, in place of Stella's pills and circles. */
const R = { panel: 14, card: 12, control: 9, small: 7 } as const;

/** The surface with its corners brought in to `radius` (a pill or a circle becomes a rounded rectangle), its focus ring following. */
const squared =
  (radius: number): SurfaceStyler =>
  (props) => {
    const own = typeof props.radius === "number" ? props.radius : radius;
    if (own <= radius) return null;
    const next: BoxProps = { radius };
    if (props.focusRing && typeof props.focusRing === "object") next.focusRing = { ...props.focusRing, radius };
    return { props: next };
  };

const CONTROL_RADIUS: Record<string, number> = { add: R.control, send: R.control, tool: R.small, scroll: 10 };

type GlassMaterial = { fx?: { glass?: Record<string, unknown> } };

/** The same glass with a shallower lens: a flat pane with a crisp edge, as a tool's panel is, rather than a droplet. */
const flatter = <M,>(material: M): M => {
  const glass = (material as GlassMaterial)?.fx?.glass;
  if (!glass) return material;
  return { ...material, fx: { ...(material as GlassMaterial).fx, glass: { ...glass, bevel: 8, depth: 30, magnification: 1.01 } } };
};

/** Studio: Stella as a workspace. The places dock beside the chat as live lists, and the chrome squares up around them. */
const look: LookDefinition = {
  id: "studio",
  modes: ["light", "dark"],
  Dock,
  EmptyChat: StudioEmptyChat,
  layout: {
    rail: "hidden",
    topBar: (parts) => <StudioTopBar {...parts} />,
  },
  materials: {
    chrome: (_t, base) => {
      const chrome = base as Record<string, unknown>;
      return { ...chrome, controls: flatter(chrome.controls), composer: flatter(chrome.composer), composerInset: flatter(chrome.composerInset), clear: flatter(chrome.clear) } as typeof base;
    },
  },
  surfaces: {
    "topbar.capsule": squared(10),
    composer: squared(R.panel),
    "composer.control": (props, ctx) => squared(CONTROL_RADIUS[ctx.variant ?? ""] ?? R.control)(props, ctx),
    chip: squared(R.control),
    "bubble.user": squared(R.card),
    "bubble.assistant": squared(R.card),
    menu: squared(R.card),
    popover: squared(R.card),
    dialog: squared(R.panel),
    toast: squared(R.card),
    button: squared(R.control),
  },
  // The top bar's own buttons (26 pt pills inside a capsule) take the capsule's inner corner, and
  // the panels anchored under them the rail's.
  styler: () => (_type, props) => {
    if (props.h === 26 && props.radius === 13) props.radius = R.small;
    else if (props.radius === 18 && props.anchor) props.radius = R.panel;
  },
};

export default look;
