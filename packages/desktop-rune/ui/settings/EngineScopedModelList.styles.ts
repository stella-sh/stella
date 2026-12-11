import { fixed, mixOklch, sheet, look, fontSize, radius, font } from "../theme";

export const useEngineScopedModelList = sheet((c, t) => ({
  engineScopedModelList: { pt: 14, pb: 4, px: 14, minH: 0 },
  engineScopedModelListHead: { ...look(fontSize["2xs"], 600, { em: 0.08 }), pb: 8, px: 8, align: "center", justify: "between", color: c.textWeak, textCase: "upper" },
  engineScopedModelListRows: { grow: 1, shrink: true, minW: 0, minH: 0, gap: 1 },
  engineScopedModelListRowSlot: { pb: 18, pr: 12, mr: -14, scrollY: true },
  engineScopedModelListRowSlot_button: { ...look(fontSize.base, font.sansWeight), py: 6, px: 11, align: "center", justify: "between", gap: 10, w: "full", minH: 34, border: fixed.clear, radius: radius.sm, color: c.textBase, textAlign: "start", hover: mixOklch(c.textStrong, 7, "transparent"), hoverColor: c.textStrong, focusFill: mixOklch(c.textStrong, 7, "transparent") },
  engineScopedModelListRowSlot_buttonSelected: { gradient: t.gradient.panel, border: c.panelSurfaceBorder, color: c.textStrong },
  engineScopedModelListRowSlot_buttonDisabled: { opacity: 0.5 },
  engineScopedModelListText: { shrink: true, minW: 0, gap: 2 },
  engineScopedModelListName: { truncate: true, nowrap: true, weight: 500 },
  engineScopedModelListDescription: { ...look(fontSize.xs, font.sansWeight), truncate: true, nowrap: true, color: c.textWeak },
  engineScopedModelListRows_p: { ...look(fontSize.xs, font.sansWeight), py: 18, px: 10, color: c.textWeak, textAlign: "center" },
  engineScopedModelListCheck: { color: c.textStrong },
}));
