import { mixOklch, sheet, look, fontSize, radius, font } from "../../theme";

export const useEngineAccounts = sheet((c) => ({
  engineAccountBadge: { align: "center", gap: 4, color: c.selectText },
  engineAccountBadgeText: { ...look(fontSize.xs, 600, { lh: 1.6 }), color: c.selectText, nowrap: true },
  settingsRowEngineAccountRow: { py: 8, px: 10, mx: -10, radius: radius.xl },
  settingsRowEngineAccountRowActive: { fill: mixOklch(c.primary, 7, "transparent") },
  settingsRowEngineAccountRowActive_engineAccountBadge: { color: c.primary },
  engineAccountIdentity: { align: "center", gap: 10, shrink: true, minW: 0 },
  engineAccountIdentityText: { shrink: true, minW: 0 },
  engineAccountIdentityText_settingsRowLabel: { truncate: true },
  engineAccountIdentityPick: { py: 6, px: 8, my: -6, mx: -8, radius: radius.lg, textAlign: "start", cursor: "pointer", motion: { dur: 0.12 }, hover: mixOklch(c.foreground, 4, "transparent") },
  engineAccountIdentityPickDisabled: { cursor: "default", hover: undefined },
  engineAccountControls: { align: "center", gap: 6 },
  engineAccountPlaces: { ...look(fontSize.xs, font.sansWeight), mt: 3, wrap: true, rowGap: 4, gap: 10, color: c.textWeak },
  engineAccountPlace: { ...look(fontSize.xs, font.sansWeight), color: c.textWeak },
  engineAccountPlaceInUse: { color: c.textStrong },
  engineAccountAdd: { align: "center", gap: 6 },
}));
