import { sheet, look, fontSize, font } from "../../theme";

export const useSubscriptionUpgradeDialog = sheet((c, t) => ({
  subscriptionUpgradeDialog: { pad: 1, maxW: 420, fill: c.glassTop, gradient: t.gradient.glass, border: c.borderWeak },
  subscriptionUpgradeDialog_dialogHeader: { pt: 20, pr: 24, pb: 17, pl: 24, align: "start", border: c.borderWeak, borderSides: [0, 0, 1, 0] },
  subscriptionUpgradeDialog_dialogDescription: { ...look(fontSize.base, font.sansWeight, { lh: 1.55, em: -0.01, family: "sans" }), pad: 0, pl: 0, pr: 0, pb: 0, mt: 8, color: c.textBase },
  subscriptionUpgradeDialog_dialogBody: { pt: 16, pb: 20, px: 24 },
  subscriptionUpgradeDialogBody: { gap: 12 },
  subscriptionUpgradeActions: { justify: "end", gap: 8 },
}));
