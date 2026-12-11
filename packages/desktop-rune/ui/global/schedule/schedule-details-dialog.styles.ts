import { mixOklch, sheet, look, fontSize, font, radius } from "../../theme";

export const useScheduleDetailsDialog = sheet((c) => ({
  scheduleDetailsDialog: { minH: 0 },
  scheduleDetailsDialog_dialogHeader: { pb: 6 },
  scheduleDetailsDialog_dialogDescription: { pb: 4, pl: 24, pr: 24, mt: 0 },
  scheduleDetailsDialog_dialogBody: { pt: 12, pb: 20, pl: 18, pr: 18 },
  scheduleDetailsDialogRows: { pad: 0, gap: 10 },
  scheduleDetailsDialogEmpty: { ...look(fontSize.base, font.sansWeight), color: c.textWeak },
  scheduleDetailsDialogRow: { py: 15, px: 17, gap: 12, border: mixOklch(c.border, 55, "transparent"), radius: radius.lg, fill: mixOklch(c.foreground, 2.5, "transparent") },
  scheduleDetailsDialogRowEnabledFalse: { opacity: 0.65 },
  scheduleDetailsDialogRowMain: { gap: 3, shrink: true, minW: 0 },
  scheduleDetailsDialogRowName: { ...look(fontSize.md, 500, { lh: 1.35 }), color: c.textStrong, truncate: true, maxLines: 2 },
  scheduleDetailsDialogRowMeta: { align: "center", gap: 6 },
  scheduleDetailsDialogRowMetaText: { ...look(fontSize.sm, font.sansWeight), color: c.textWeak },
  scheduleDetailsDialogRowMetaSep: { opacity: 0.6 },
  scheduleDetailsDialogRowUrl: { align: "center", gap: 8, minW: 0, mt: 3 },
  scheduleDetailsDialogRowActions: { align: "center", gap: 6, wrap: true },
  scheduleDetailsDialogRowError: { ...look(fontSize.sm, font.sansWeight), color: c.destructive },
}));
