import { sheet, radius, look, fontSize, font } from "../theme";

export const usePromptPresetCard = sheet((c) => ({
  promptPresetEditor: { mt: 12, gap: 10 },
  promptPresetTextarea: { ...look(fontSize.sm, font.sansWeight, { lh: 1.5 }), py: 9, px: 11, w: "full", color: c.textStrong, border: c.border, radius: radius.lg, fill: c.surfaceInset, minH: 260, mono: true, scrollX: true },
  promptPresetActions: { wrap: true, gap: 8, align: "center" },
  promptPresetActionsSpacer: { grow: 1, shrink: true, minW: 0 },
  promptPresetStatus: { ...look(fontSize.sm, font.sansWeight), opacity: 0.75 },
  promptPresetStatusError: { color: c.danger, opacity: 1 },
}));
