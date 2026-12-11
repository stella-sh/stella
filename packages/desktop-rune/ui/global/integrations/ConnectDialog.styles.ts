import { mixOklch, sheet, look, fontSize, radius, font } from "../../theme";

export const useConnectDialog = sheet((c, t) => ({
  connectDialog_dialogBody: { pt: 2, pb: 24, px: 24, grow: 1, shrink: true, minW: 0, minH: 0, gap: 22 },
  connectSection: { gap: 10 },
  connectSectionTitle: { ...look(fontSize.sm, 600, { em: -0.005, family: "sans" }), color: c.textWeak },
  connectPanel: { pad: 21, justify: "center", radius: radius.xl, fill: c.surfaceInset, border: c.borderWeak },
  connectSection_button: { selfAlign: "start" },
  connectList: { pad: 1, clip: 12, radius: radius.xl, fill: c.surfaceInset, border: c.borderWeak },
  connectListLoading: { h: 58 },
  connectDevice: { py: 10, pr: 14, pl: 16, align: "center", gap: 12, minH: 58 },
  connectDeviceDot: { w: 8, h: 8, radius: radius.full, fill: c.textWeaker },
  connectDeviceDotDevicePresenceOnline: { fill: c.success },
  connectDeviceText: { grow: 1, shrink: true, minW: 0, gap: 2 },
  connectDeviceName: { align: "center", gap: 8, shrink: true, minW: 0 },
  connectDeviceLabel: { ...look(fontSize.md, 500, { em: -0.01, family: "sans" }), truncate: true, nowrap: true, color: c.textStrong },
  connectDeviceTag: { ...look(fontSize.xs, 500, { family: "sans" }), py: 1, px: 7, radius: radius.full, fill: mixOklch(c.foreground, 7, "transparent"), color: c.textWeak },
  connectDeviceMeta: { ...look(fontSize.sm, font.sansWeight, { family: "sans" }), color: c.textWeak },
  connectDeviceSwitch_switchControlStateUnchecked: { border: c.borderStrong, fill: mixOklch(c.foreground, 14, "transparent") },
  connectNote: { ...look(fontSize.sm, font.sansWeight, { family: "sans" }), color: c.textWeak },
  connectNoteError: { color: t.vars["--text-error"] },
}));
