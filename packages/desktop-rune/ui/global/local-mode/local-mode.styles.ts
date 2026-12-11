import { mix, sheet, radius, look, fontSize, font } from "../../theme";

export const useLocalMode = sheet((c, t) => ({
  localModeBanner: { py: 6, pr: 8, pl: 14, absolute: { top: 6 }, raise: true, align: "center", w: "fit", maxW: 640, radius: radius["2xl"], fill: c.overlayTop, gradient: t.gradient.overlay, shadows: t.shadow.overlay },
  localModeBannerText: { ...look(fontSize.sm, font.sansWeight, { lh: 1.35 }), shrink: true, minW: 0, color: c.mutedForeground },
  localModeChoiceActions: { justify: "end", gap: 10 },
  localModeBannerLead: { color: c.textBase, weight: 600 },
  waitingMessages: { mt: 10, mb: 4, align: "end", gap: 6 },
  waitingMessage: { ...look(fontSize.md, font.sansWeight, { lh: 1.45 }), py: 10, px: 14, maxW: "78%", border: mix(c.primary, 55, "transparent"), borderDash: 4, radius: radius["3xl"], color: c.textBase },
  waitingMessagesNote: { align: "center", gap: 10 },
  waitingMessagesNoteText: { ...look(fontSize.sm, font.sansWeight), color: c.mutedForeground },
  signOutChoice: { maxW: 420 },
  signOutChoiceBody: { pt: 4, pb: 24, px: 24, gap: 16, align: "stretch" },
  signOutChoice_signOutChoiceText: { ...look(fontSize.md, font.sansWeight, { lh: 1.5 }), pad: 0, pl: 0, pr: 0, pb: 0, mt: 0, color: c.textBase },
  signOutChoiceCheck: { ...look(fontSize.base, font.sansWeight, { lh: 1.45 }), py: 12, px: 13, gap: 10, align: "start", border: c.border, radius: radius.md, color: c.textBase, cursor: "pointer" },
  signOutChoiceCheck_input: { mt: 2 },
  signOutChoiceCheckText: { ...look(fontSize.base, font.sansWeight, { lh: 1.45 }), color: c.textBase },
  signOutChoiceCheck_small: { ...look(fontSize.sm, font.sansWeight), mt: 2, color: c.mutedForeground },
}));
