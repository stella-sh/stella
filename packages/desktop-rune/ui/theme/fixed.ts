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
  /** Live control: drawn over other apps, light and dark. `ask` is a question waiting for an answer. */
  live: { surface: "rgba(18,19,23,0.95)", ink: "#ffffff", onInk: "#121317", blue: "#4878db", ask: "#3a66c8", problem: "#ff8a80" },
} as const;
