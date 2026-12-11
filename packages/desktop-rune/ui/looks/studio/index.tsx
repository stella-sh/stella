import type { BoxProps } from "../../rune";
import type { LookDefinition, SurfaceStyler } from "../types";
import { Dock } from "./Dock";
import { StudioEmptyChat } from "./EmptyChat";
import { StudioTopBar } from "./TopBar";

const R = { panel: 14, card: 12, control: 9, small: 7 } as const;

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

const flatter = <M,>(material: M): M => {
  const glass = (material as GlassMaterial)?.fx?.glass;
  if (!glass) return material;
  return { ...material, fx: { ...(material as GlassMaterial).fx, glass: { ...glass, bevel: 8, depth: 30, magnification: 1.01 } } };
};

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
  styler: () => (_type, props) => {
    if (props.h === 26 && props.radius === 13) props.radius = R.small;
    else if (props.radius === 18 && props.anchor) props.radius = R.panel;
  },
};

export default look;
