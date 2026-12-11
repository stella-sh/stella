import { sheet, look, fontSize, font } from "../../theme";

export const useAntigravity = sheet((c) => ({
  antigravityPickerSignIn: { pt: 6, pb: 10, px: 10, align: "center", justify: "between", gap: 12 },
  antigravityPickerSignInHint: { ...look(fontSize.xs, font.sansWeight, { lh: 1.4 }), shrink: true, minW: 0, color: c.textWeak },
  antigravityPickerPrompt: { pb: 4, px: 10 },
}));
