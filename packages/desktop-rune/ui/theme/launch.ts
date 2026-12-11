// The launch screen's colours. A plain module with no imports: the host draws the launch frame
// (host/services/launch-frame.ts via shell/launch-mark.ts) before React, the theme and the kit load.

/** Stella's own background and ink per system mode, before the theme is known. */
export const LAUNCH_COLORS = {
  light: { bg: "#fdfdfb", fg: "#141413" },
  dark: { bg: "#0f0f0d", fg: "#f4f3ee" },
} as const;

/** The mark's soft drop shadow: offset, blur and colour (black at 10%). */
export const LAUNCH_MARK_SHADOW = [14, 24, "#0000001a"] as const;
