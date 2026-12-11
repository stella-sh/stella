import { font, fontSize, look, mixOklch, radius, sheet } from "../theme";

/** The usage screen's text: Manrope at -0.02em, line-height 1.5 unless given. */
const ut = (size: number, weight: number = font.sansWeight, lh = 1.5) => look(size, weight, { lh, em: -0.02, family: "sans" });

/** desktop-ui's usage.css container queries, by the screen's inline size. */
export type UsageLayout = { narrow: boolean; wide: boolean };

export const usageLayout = (width: number): UsageLayout => ({
  narrow: width > 0 && width <= 460,
  wide: width >= 680,
});

export const useUsage = sheet((c, t) => {
  const line = mixOklch(c.foreground, 7, "transparent");
  return {
    usageLine: { fill: line },
    usageFocusRing: { focusRing: { width: 2, offset: 2, color: c.ring } },
    usageScreen: { w: "full", pt: 18, pb: 28, align: "stretch" },
    usageText: { ...ut(fontSize.lg), color: c.foreground },
    usageHeader: { w: "full", mb: 16, gap: 14, align: "center", justify: "between" },
    usageHeaderNarrow: { align: "stretch" },
    usageHeaderText: { grow: 1, shrink: true, minW: 0, color: c.textWeak, ...ut(fontSize.base) },
    usageFiltersWrap: { w: "full", gap: 12, pb: 18 + 1, mb: 20, border: line, borderSides: [0, 0, 1, 0], align: "stretch" },
    usageRangePicker: { align: "center", gap: 20, rowGap: 20, wrap: true },
    usageRangeItem: { pt: 2, align: "center" },
    usageRangeText: { color: c.textWeak, ...look(fontSize.md, 600, { lh: 1.5, em: -0.015, family: "sans" }), nowrap: true, motion: { dur: 0.14 }, hoverColor: c.textBase },
    usageRangeTextActive: { color: c.textStrong, hoverColor: c.textStrong },
    usageRangeDot: { mt: 5, w: 5, h: 5, radius: radius.full, fill: c.primary, motion: { dur: 0.14 } },
    usageFilters: { w: "full", gap: 8, rowGap: 8 },
    usageSelection: { w: "full", mb: 18, pt: 12, pb: 12 + 1, gap: 10, align: "start", border: line, borderSides: [0, 0, 1, 0] },
    usageSelectionWide: { align: "center", justify: "between", gap: 16 },
    usageSelectionInfo: { shrink: true, minW: 0, maxW: "full", gap: 8, rowGap: 8, align: "center", wrap: true },
    usageSelectionInfoWide: { wrap: false },
    usageSelectionKind: { color: c.textWeak, ...ut(fontSize.xs, 600), nowrap: true },
    usageSelectionName: { shrink: true, minW: 0, truncate: true, nowrap: true, color: c.foreground, ...ut(fontSize.lg, 700) },
    usageSelectionId: { w: "full", truncate: true, nowrap: true, color: c.textWeak, ...look(fontSize.xs, font.sansWeight, { lh: 1.5, em: -0.02 }), mono: true },
    usageSelectionIdWide: { w: undefined, grow: 1, shrink: true, minW: 0 },
    usageWarning: { w: "full", mb: 18, pt: 12, pb: 12 + 1, border: line, borderSides: [0, 0, 1, 0] },
    usageWarningText: { color: c.textWeak, ...ut(fontSize.base) },
    usageState: { w: "full", minH: 300, gap: 8, align: "center", justify: "center" },
    usageStateText: { color: c.textWeak, ...ut(fontSize.lg), textAlign: "center" },
    usageStateTitle: { color: c.textStrong, ...ut(fontSize.xl, 600), textAlign: "center" },
    usageSummary: { w: "full", gap: 24, rowGap: 16, pb: 22 + 1, border: line, borderSides: [0, 0, 1, 0] },
    usageSummaryItem: { gap: 4, minW: 0, align: "start" },
    usageSummaryLabel: { color: c.textWeak, ...ut(fontSize.sm, 500) },
    usageSummaryValue: { ...look(fontSize["3xl"], 700, { lh: 1.1, em: -0.03, family: font.display }), features: "'tnum' 1", color: c.textStrong },
    usageSummaryNote: { color: c.textWeaker, ...ut(fontSize.sm), features: "'tnum' 1" },
    usagePanel: { w: "full", pt: 22 + 1, border: line, borderSides: [1, 0, 0, 0], align: "stretch" },
    usagePanelAfterSummary: { pt: 22, borderSides: [0, 0, 0, 0] },
    usagePanelHeading: { w: "full", mb: 12, gap: 16, align: "start", justify: "between" },
    usagePanelTitle: { color: c.textStrong, ...ut(fontSize.lg, 600) },
    usagePanelDescription: { mt: 3, color: c.textWeak, ...ut(fontSize.sm, font.sansWeight, 1.45) },
    usageChart: { w: "full", mb: 8 },
    usageChartTick: { ...ut(fontSize["2xs"]), color: c.textWeak },
    usageChartTooltip: { py: 9, px: 11, gap: 3, border: c.border, radius: radius.lg, fill: c.popover, shadows: t.shadow.lg },
    usageChartTooltipText: { color: c.textWeak, ...ut(fontSize.xs) },
    usageChartTooltipTitle: { mb: 2, color: c.foreground, ...ut(fontSize.xs, 700) },
    usageTableScroll: { w: "full", scrollX: true },
    usageTableLine: { border: line, borderSides: [0, 0, 1, 0] },
    usageTableRowHover: { hover: mixOklch(c.foreground, 2.5, "transparent") },
    usageTableHead: { px: 10, justify: "center" },
    usageTableHeadText: { color: c.textWeak, ...ut(fontSize.xs, 500), nowrap: true },
    usageTableCell: { px: 10, justify: "center" },
    usageTableCellText: { color: c.foreground, ...ut(fontSize.sm), nowrap: true, features: "'tnum' 1" },
    usageThreadLink: { py: 2, gap: 2, minW: 190, maxW: 320, align: "start" },
    usageThreadLinkKind: { color: c.textWeak, ...ut(fontSize.xs, 600), nowrap: true },
    usageThreadLinkName: { maxW: "full", truncate: true, nowrap: true, color: c.textStrong, ...ut(fontSize.sm, 600) },
    usageThreadLinkId: { color: c.textWeaker, ...ut(fontSize["2xs"]), nowrap: true },
    usageCallThread: { py: 2 },
    usageCallThreadText: { color: c.textStrong, ...ut(fontSize.sm), nowrap: true, features: "'tnum' 1" },
    usageCallProvider: { mb: 1, maxW: 260, truncate: true, nowrap: true, color: c.textWeak, ...ut(fontSize["2xs"]) },
    usageCallModel: { maxW: 260, truncate: true, nowrap: true, color: c.foreground, ...ut(fontSize.sm, 700) },
    usageCallApi: { mt: 1, maxW: 260, truncate: true, nowrap: true, color: c.textWeaker, ...ut(fontSize["2xs"]) },
    usageCallStopFailed: { color: c.destructive },
    usageTableMore: { w: "full", pt: 12, pb: 4, align: "start" },
    usageTableNote: { mt: 8, color: c.textWeak, ...ut(fontSize.sm) },
  };
});
