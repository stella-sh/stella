import { sheet, look, fontSize, font } from "../theme";

export const useAgentModelPicker = sheet((c) => ({
  agentModelPicker: { grow: 1, shrink: true, minW: 0, gap: 10, minH: 0 },
  agentModelPickerBody: { grow: 1, shrink: true, minW: 0, minH: 0, justify: "start", scrollY: true },
  agentModelPickerHeader: { align: "center", justify: "between", gap: 8 },
  agentModelPickerSelectedControls: { grow: 1, shrink: true, minW: 0, gap: 6 },
  agentModelPickerEngineOptions: { px: 2, align: "center", justify: "end", gap: 16, minH: 24 },
  agentModelPickerReasoning: { ...look(fontSize.xs, 500), grow: 1, shrink: true, minW: 0, align: "center", gap: 6, color: c.textWeak, nowrap: true },
  agentModelPickerReasoningIcon: { color: c.textWeak },
  agentModelPicker_modelPickerShell: { clip: 0, grow: 1, shrink: true, minW: 0, minH: 0 },
  agentModelPickerConnectionRow: { pt: 4, pb: 6, px: 2, align: "center", gap: 8 },
  agentModelPickerConnection: { ...look(fontSize.xs, font.sansWeight, { lh: 1.4 }), pt: 4, pb: 6, px: 2, color: c.textWeak },
  agentModelPickerLoadError: { pt: 4, pb: 6, px: 2 },
}));
