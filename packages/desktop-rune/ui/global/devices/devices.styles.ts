import { sheet, look, fontSize, font } from "../../theme";

export const useDevicesStyles = sheet((c) => ({
  shortBlock: { align: "center", gap: 4 },
  shortCode: { ...look(fontSize["4xl"], 600), mono: true, tracking: 3, color: c.textStrong, textAlign: "center" },
  offlineBlock: { gap: 6 },
  quietLink: { selfAlign: "center" },
  sectionLabel: { ...look(fontSize.sm, 600), color: c.textWeak },
  nearbyList: { gap: 2 },
  nearbyRow: { align: "center", gap: 12, py: 8, minW: 0 },
  nearbyName: { ...look(fontSize.md, font.sansWeight), grow: 1, shrink: true, minW: 0, color: c.textStrong, truncate: true, nowrap: true },
  nearbyEmpty: { ...look(fontSize.sm, font.sansWeight, { lh: 1.5 }), color: c.textWeak },
  confirmDigits: { ...look(fontSize["4xl"], 600), mono: true, tracking: 4, color: c.textStrong, textAlign: "center" },
}));
