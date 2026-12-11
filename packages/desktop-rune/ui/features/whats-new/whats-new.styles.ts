import { font, fontSize, look, mixOklch, radius, sheet } from "../../theme";
import { systemFontFamily } from "../../theme/system-font";

/** Dialog body text: the system face, line-height 1.5 unless given, no tracking. */
const body = (size: number, weight: number = font.sansWeight, lh = 1.5) => look(size, weight, { lh, em: 0, family: systemFontFamily() });

/** A release demo's corner radius (the frame and the page inside it). */
export const DEMO_RADIUS = radius["2xl"];
export const DETAIL_WIDTH = 600;
export const RAIL_WIDTH = 252;
export const DETAIL_PADDING = 48;

export const useWhatsNew = sheet((c) => ({
    whatsNew: { grow: 1, shrink: true, minH: 0, w: "full" },
  whatsNewRail: { w: RAIL_WIDTH, minH: 0, border: c.borderWeak, borderSides: [0, 1, 0, 0], fill: mixOklch(c.foreground, 2.5, "transparent") },
  whatsNewTitle: { pt: 20, pb: 12, px: 20, ...look(fontSize.lg, 600, { em: -0.02, lh: 1.3, family: font.display }), color: c.textStrong, role: "heading" },
  whatsNewList: { grow: 1, shrink: true, minH: 0, gap: 2, pb: 12, px: 10, scrollY: true },
  whatsNewItem: { py: 8, px: 10, gap: 2, w: "full", radius: radius.md, hover: mixOklch(c.foreground, 5, "transparent"), focusRing: { width: 2, offset: 0, color: mixOklch(c.ring, 50, "transparent"), radius: radius.md } },
  whatsNewItemActive: { fill: c.selectFill, hover: c.selectFill },
  whatsNewItemTitle: { ...body(fontSize.base, 500, 1.35), color: c.textBase, hoverColor: c.textStrong, maxLines: 1, truncate: true },
  whatsNewItemTitleActive: { color: c.selectText, hoverColor: c.selectText },
  whatsNewItemDate: { ...body(fontSize.sm, font.sansWeight, 1.35), color: c.textWeak, maxLines: 2, truncate: true },
  whatsNewItemDateActive: { color: mixOklch(c.selectText, 62, "transparent") },
  // The chosen day: its releases together, newest first, a short hairline between them.
  whatsNewPane: { grow: 1, shrink: true, minW: 0, minH: 0, pt: 44, pb: 40, px: DETAIL_PADDING, scrollY: true },
  whatsNewDetail: { maxW: DETAIL_WIDTH, w: "full" },
  whatsNewDayTitle: { mb: 26, ...look(fontSize["2xl"], 600, { em: -0.03, lh: 1.2, family: font.display }), color: c.textStrong, role: "heading", balance: true },
  whatsNewDivider: { w: 72, h: 1, my: 30, fill: c.borderWeak },
  whatsNewRelease: { gap: 0 },
  whatsNewReleaseTime: { mb: 4, ...body(fontSize.sm), color: c.textWeak },
  whatsNewReleaseTitle: { mb: 14, ...look(fontSize.lg, 600, { em: -0.01, lh: 1.35, family: systemFontFamily() }), color: c.textStrong, role: "heading", balance: true },
  // A release demo: 16:10, the page's own background behind it while it loads.
  whatsNewDemo: { w: "full", aspect: 16 / 10, mb: 26, radius: DEMO_RADIUS, clip: DEMO_RADIUS, fill: c.background, border: c.borderWeak },
  whatsNewNotesHighlights: { gap: 14 },
  whatsNewNotesMore: { gap: 9 },
  whatsNewNote: { pl: 18, w: "full" },
  whatsNewNoteHighlightText: { ...body(fontSize.md, font.sansWeight, 1.55), color: c.textStrong, w: "full" },
  whatsNewNoteMoreText: { ...body(fontSize.base, font.sansWeight, 1.55), color: c.textBase, w: "full" },
  whatsNewDotHighlight: { absolute: { left: 2, top: Math.round(fontSize.md * 0.62) }, w: 5, h: 5, radius: radius.full, fill: c.textWeak },
  whatsNewDotMore: { absolute: { left: 2, top: Math.round(fontSize.base * 0.68) }, w: 4, h: 4, radius: radius.full, fill: c.textWeak, opacity: 0.7 },
  whatsNewMore: { mt: 12, w: "full" },
  whatsNewMoreToggle: { selfAlign: "start", align: "center", gap: 6, py: 4, px: 6, ml: -6, radius: radius.sm, hover: mixOklch(c.foreground, 5, "transparent"), focusRing: { width: 2, offset: 0, color: mixOklch(c.ring, 50, "transparent"), radius: radius.sm } },
  whatsNewMoreTitle: { ...body(fontSize.sm, 600), color: c.textBase },
  whatsNewMoreCount: { ...body(fontSize.sm), color: c.textWeak },
  whatsNewProduct: { weight: 600, color: c.textStrong },
}));
