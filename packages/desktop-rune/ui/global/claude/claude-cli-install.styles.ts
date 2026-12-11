import { mixOklch, sheet, look, fontSize, font, radius } from "../../theme";

export const useClaudeCliInstall = sheet((c) => ({
  claudeInstall: { gap: 6, shrink: true, minW: 0 },
  claudeInstallLabel: { ...look(fontSize.sm, font.sansWeight), color: c.textStrong },
  claudeInstallBar: { clip: radius.full, h: 4, radius: radius.full, fill: mixOklch(c.foreground, 10, "transparent") },
  claudeInstallBar_span: { h: "full", fill: c.primary, motion: { dur: 0.24 } },
  claudeInstallBarIndeterminate_span: { w: "30%" },
  claudeInstallWhy: { ...look(fontSize.xs, font.sansWeight, { lh: 1.5 }), color: c.textWeaker },
  claudeInstallError: { ...look(fontSize.xs, font.sansWeight, { lh: 1.5 }), color: c.danger },
  claudeInstallLink: { color: c.textStrong },
}));
