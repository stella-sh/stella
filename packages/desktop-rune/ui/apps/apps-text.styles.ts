import { font, fontSize, look, sheet } from "../theme";

/** The Apps shelf's text: headings, status lines and card labels. */
export const useAppsText = sheet((c) => ({
  heading: { ...look(fontSize.sm, 500), color: c.textWeak },
  status: { ...look(fontSize.sm, font.sansWeight), color: c.textWeak },
  cardLabel: { ...look(fontSize.base, font.sansWeight, { lh: 1.35 }), color: c.textStrong, grow: 1, shrink: true, minW: 0, maxW: "full", truncate: true, nowrap: true },
  appStatus: { ...look(fontSize.lg, font.sansWeight), color: c.textWeak, textAlign: "center" },
  appStatusTitle: { ...look(fontSize.lg, 700), color: c.textWeak, textAlign: "center" },
}));
