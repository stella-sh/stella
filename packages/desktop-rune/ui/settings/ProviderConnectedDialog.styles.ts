import { font, sheet, look, fontSize, radius } from "../theme";

export const useProviderConnectedDialog = sheet((c) => ({
  providerConnectedDialog_dialogBody: { pt: 0, pb: 24, px: 24 },
  providerConnectedDialogBody: { gap: 10 },
  providerConnectedRow: { py: 13, px: 15, align: "start", gap: 12, radius: radius.md, border: c.borderWeak, fill: c.card, motion: { dur: 0.12 }, hover: c.surfaceRaisedHover, hoverBorder: c.borderBase },
  providerConnectedRow_input: { mt: 3 },
  providerConnectedRow_span: { gap: 2, shrink: true, minW: 0 },
  providerConnectedRowLabel: { ...look(fontSize.base, 500, { em: -0.01, family: "sans" }), color: c.textStrong },
  providerConnectedRowDesc: { ...look(fontSize.sm, font.sansWeight, { lh: 1.5, em: -0.005, family: "sans" }), color: c.textWeak },
  providerConnectedError: { ...look(fontSize.sm, font.emphasisWeight, { lh: 1.5 }), color: c.destructive },
  providerConnectedActions: { mt: 6, align: "center", justify: "end", gap: 10 },
}));
