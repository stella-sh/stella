import { mixOklch, sheet, look, fontSize, font, radius } from "../../theme";

export const useAppsSection = sheet((c) => ({
  appsSectionBody: { grow: 1, shrink: true, minW: 0, minH: 0 },
  appsSectionLibrary: { absolute: { left: 0, top: 0, right: 0, bottom: 0 }, clip: 0, minH: 0 },
  appsSectionScroll: { grow: 1, shrink: true, minH: 0, clip: 0 },
  appsShelfTabsWrap: { shrink: false, pt: 12, pb: 4, px: 10, justify: "center", maxW: 340, w: "full", selfAlign: "center" },
  appsSectionCardAction: { pr: 6, shrink: false },
  appsSectionGrid: { gap: 2 },
  cloudAppsLibrary: { pt: 8, pb: 7, px: 10, border: c.borderWeak, borderSides: [0, 0, 1, 0] },
  cloudAppsLibraryHeading: { ...look(fontSize.sm, 500), pb: 3, px: 9, align: "center", justify: "between", gap: 8, minH: 28, color: c.textWeak },
  cloudAppsLibraryGrid: { pad: 0 },
  cloudAppsLibraryBadge: { ...look(fontSize.sm, font.sansWeight), color: c.textWeak },
  cloudAppsLibraryStatus: { ...look(fontSize.sm, font.sansWeight), py: 10, px: 14, align: "center", justify: "center", gap: 7, color: c.textWeak },
  appsSectionCard: { pad: 0, w: "full", align: "center", minH: 40, radius: radius.md, color: c.foreground, motion: { dur: 0.12 }, hover: mixOklch(c.foreground, 5, "transparent"), hoverColor: c.textStrong },
  appsSectionCardOpen: { py: 8, px: 9, grow: 1, shrink: true, minW: 0, selfAlign: "stretch", align: "center", gap: 9, textAlign: "start" },
  appsSectionCardLabel: { ...look(fontSize.base, 400, { lh: 1.35 }), grow: 1, shrink: true, minW: 0, maxW: "full", color: c.textStrong, truncate: true, nowrap: true },
  appsSectionCardIcon: { color: c.textWeak },
  persistentUserAppStatus: { py: 24, px: 20, absolute: { left: 0, top: 0, right: 0, bottom: 0 }, align: "center", justify: "center", gap: 10, color: c.textWeak, textAlign: "center", fill: c.background },
  persistentUserAppStatus_strong: { ...look(fontSize.base, font.sansWeight), color: c.textStrong },
  persistentCloudAppSurface: { absolute: { left: 0, top: 0, right: 0, bottom: 0 }, shrink: true, minW: 0, minH: 0 },
  appsSectionLoading: { ...look(fontSize.sm, font.sansWeight), pad: 24, grow: 1, shrink: true, minW: 0, align: "center", justify: "center", gap: 7, color: c.textWeak },
  appsSectionRefreshError: { py: 10, px: 14 },
}));
