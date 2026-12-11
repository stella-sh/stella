import { mixOklch, sheet, look, fontSize, font } from "../../theme";

export const useEngineConnectPrompt = sheet((c) => ({
  engineConnectPrompt: { py: 4, gap: 6 },
  engineConnectPromptHint: { ...look(fontSize.sm, font.sansWeight, { lh: 1.45 }), color: mixOklch(c.textBase, 70, c.textWeak) },
  engineConnectPromptError: { ...look(fontSize.sm, font.sansWeight), color: c.danger },
  engineConnectPromptActions: { justify: "end", gap: 6 },
  engineConnectPromptLink: { color: c.textBase },
}));
