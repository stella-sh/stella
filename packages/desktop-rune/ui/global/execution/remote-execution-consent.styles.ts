import { mixOklch, sheet, look, fontSize, font, radius } from "../../theme";

export const useRemoteExecutionConsent = sheet((c) => ({
  remoteExecutionConsent: { maxW: 420 },
  remoteExecutionConsentBody: { pt: 4, pb: 24, px: 24, gap: 16, align: "stretch" },
  remoteExecutionConsentBody_remoteExecutionConsentText: { pad: 0, pl: 0, pr: 0, pb: 0, mt: 0 },
  remoteExecutionConsentText: { ...look(fontSize.md, font.sansWeight), color: c.mutedForeground },
  remoteExecutionConsentNote: { ...look(fontSize.sm, font.sansWeight, { lh: 1.5 }), color: c.mutedForeground },
  remoteExecutionConsentError: { ...look(fontSize.sm, font.sansWeight), py: 10, px: 14, color: c.destructive, fill: mixOklch(c.destructive, 10, "transparent"), radius: radius.md },
  remoteExecutionConsentActions: { justify: "end", gap: 10 },
}));
