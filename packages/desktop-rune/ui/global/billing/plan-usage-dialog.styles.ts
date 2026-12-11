import { mixOklch, sheet, radius, look, fontSize } from "../../theme";

export const usePlanUsageDialog = sheet((c) => ({
  planUsageDialogHeader: { pt: 20, pr: 16, pb: 16 + 1, pl: 24, border: mixOklch(c.foreground, 7, "transparent"), borderSides: [0, 0, 1, 0] },
  planUsageTabs: { align: "center", gap: 24 },
  planUsageTabsItemText: { ...look(fontSize.lg, 600, { lh: 1.2, em: -0.02 }), nowrap: true },
  planUsageTabsItem: { pt: 2, pb: 0, align: "center", radius: radius.sm, color: c.textWeak, nowrap: true, motion: { dur: 0.15 }, hoverColor: c.textBase },
  planUsageTabsItemActive: { color: c.textStrong, hoverColor: c.textStrong },
  planUsageTabsDot: { mt: 5, w: 5, h: 5, radius: radius.full, fill: c.primary, motion: { dur: 0.15 } },
  planUsageDialogBody: { pt: 0, pb: 28, px: 28, minW: 0 },
}));
