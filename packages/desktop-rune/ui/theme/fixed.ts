import { alpha } from "./color";

export const fixed = {
  clear: "#00000000",
  white: "#ffffff",
  black: "#000000",
  badge: "#e5484d",
  shade: (a: number) => alpha("#000000", a),
  light: (a: number) => alpha("#ffffff", a),
  page: { light: "#ffffff", dark: "#121212", ink: "#3a3a3c" },
  recorder: { panel: "#16161a", ink: "#f4f2ec", muted: "#a9a7a0", hint: "#7d7b75", red: "#e5372b", mark: "#ff3b30" },
  update: { light: "#1d1d1f", dark: "#f5f5f7" },
  viewerWindow: "#101016",
} as const;
