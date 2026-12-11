import { sheet, radius, look, fontSize } from "../../theme";

export const usePrimitives = sheet((c) => ({
  floatingSelectionChip: { ...look(fontSize.sm, 600, { lh: 1, family: "sans" }), px: 12, align: "center", gap: 7, h: 28, radius: radius.full, nowrap: true, motion: { dur: 0.12 } },
  floatingSelectionChipLogo: { w: 14, h: 14 },
  floatingSelectionChipLabel: { nowrap: true },
  stellaLoaderCircle: { color: c.textWeak },
}));
