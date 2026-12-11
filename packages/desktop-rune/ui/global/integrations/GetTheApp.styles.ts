import { fixed, hex, sheet, radius, look, fontSize } from "../../theme";

export const useGetTheApp = sheet((c) => ({
  getApp: { align: "center", gap: 16 },
  getAppPlatforms: { pad: 4, gap: 2, radius: radius.full, fill: c.surfaceInset, border: c.borderWeak },
  getAppPlatformText: look(fontSize.sm, 600, { em: -0.005, family: "sans" }),
  getAppPlatform: { px: 14, align: "center", gap: 6, h: 28, radius: radius.full, color: c.textWeak, motion: { dur: 0.15 }, hoverColor: c.textStrong },
  getAppPlatformActive: { fill: c.background, color: c.textStrong, shadows: [{ x: 0, y: 0, blur: 0, spread: 1, color: c.borderWeak }, { x: 0, y: 1, blur: 2, color: hex("rgba(0, 0, 0, 0.08)") }] },
  getAppPlatform_svg: { w: 14, h: 14 },
  getAppQr: { pad: 8, w: 168, h: 168, radius: radius.xl, fill: fixed.white, shadows: [{ x: 0, y: 0, blur: 0, spread: 1, color: c.borderWeak }] },
  getAppQr_img: { w: 152, h: 152 },
}));
