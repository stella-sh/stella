import { mixOklch, sheet, radius, look, fontSize, font } from "../theme";

export const useProviderOnlyPicker = sheet((c) => ({
  providerOnlyPicker: { gap: 4 },
  providerOnlyRow: { pad: 1, radius: radius.lg, border: mixOklch(c.border, 50, "transparent"), motion: { dur: 0.12 } },
  providerOnlyRowSelected: { border: c.border },
  providerOnlyRowExpanded: { border: c.border },
  providerOnlyRowMain: { py: 10, px: 12, align: "center", justify: "between", gap: 12, textAlign: "start", color: c.textStrong, radius: radius.lg, hover: mixOklch(c.textStrong, 5, "transparent") },
  providerOnlyRowIcon: { align: "center", justify: "center", w: 18, color: c.textWeak },
  providerOnlyRowIcon_svg: { opacity: 0.58, motion: { dur: 0.12 } },
  providerOnlyRowSelected_providerOnlyRowIcon: { color: c.textStrong },
  providerOnlyRowSelected_providerOnlyRowIcon_svg: { opacity: 1 },
  providerOnlyRowText: { grow: 1, shrink: true, minW: 0, gap: 2 },
  providerOnlyRowName: { ...look(fontSize.base, 500), color: c.textStrong },
  providerOnlyRowDesc: { ...look(fontSize.xs, font.sansWeight), color: c.textWeak },
  providerOnlyRowMeta: { align: "center", gap: 8 },
  providerOnlyRowStatus: { ...look(fontSize.xs, 500), py: 3, px: 9, color: c.textWeak, radius: radius.full, border: mixOklch(c.border, 60, "transparent") },
  providerOnlyRowStatusOn: { color: c.textStrong, border: mixOklch(c.textStrong, 25, "transparent") },
  providerOnlyRowCheck: { color: c.textStrong },
  providerOnlyRowAuth: { pt: 4, pb: 12, px: 12, gap: 8 },
  providerOnlyRowAuthLine: { align: "center", gap: 8 },
  providerOnlyRowAuthLine_textField: { grow: 1, shrink: true, minW: 0 },
  providerOnlyRowAuthError: { ...look(fontSize.xs, font.sansWeight), color: c.destructive },
}));
