import { lookMaterial } from "../looks/seams";
import type { Effect } from "../../host/rune-jsx/props";
import { legibleGlass, type Material } from "../kit/legible-glass";
import { derive, mixOklch, type Gradient, type Shadow, type Tokens } from "../theme";

const highlight = (t: Tokens): Shadow => ({ x: 0, y: 1, blur: 0, spread: 0, color: t.c.panelSurfaceHighlight, inset: true });

export const panelSurface = (t: Tokens) =>
  derive(t, "chat:panel-surface", (k) =>
    lookMaterial(k, "panel", {
      gradient: k.gradient.panel,
      border: k.c.panelSurfaceBorder,
      hoverBorder: k.c.panelSurfaceBorderHover,
      shadows: [highlight(k)],
    }),
  );

export const floatingCard = (t: Tokens) =>
  derive(t, "chat:floating-card", (k): Material & { gradient?: Gradient; enter: Effect } => ({
    ...legibleGlass(k, k.shadow.md, k.dark ? 0.86 : 0.88),
    enter: { scale: 0.96, y: 6, dur: 0.2, bounce: 0 } satisfies Effect,
  }));

export const previewCard = (t: Tokens) =>
  derive(t, "chat:preview-card", (k) =>
    lookMaterial(k, "previewCard", {
      fill: k.c.background,
      gradient: k.gradient.panel,
      border: k.c.panelSurfaceBorder,
      shadows: [...k.shadow.overlay, highlight(k)],
    }),
  );

export const pillColors = (t: Tokens) =>
  derive(t, "chat:pill", (k) =>
    lookMaterial(k, "pill", {
      text: mixOklch(k.c.textStrong, 80, k.c.primary),
      icon: mixOklch(k.c.primary, 70, k.c.foreground),
      border: mixOklch(k.c.primary, 22, k.c.border),
      fill: mixOklch(k.c.primary, 10, k.c.card),
      hoverBorder: mixOklch(k.c.primary, 38, k.c.border),
      hoverFill: mixOklch(k.c.primary, 16, k.c.card),
    }),
  );
