import { sheet, look, fontSize, font } from "../../theme";

export const useEnginePlace = sheet((c) => ({
  enginePlaceNote: { pt: 6, pb: 10, px: 10, align: "center", justify: "between", gap: 12 },
  enginePlaceNote_p: { ...look(fontSize.xs, font.sansWeight, { lh: 1.4 }), shrink: true, minW: 0, color: c.textWeak },
  enginePlaceLine: { ...look(fontSize.xs, font.sansWeight, { lh: 1.4 }), pt: 2, pb: 8, px: 10, shrink: true, minW: 0, color: c.textWeak },
}));
