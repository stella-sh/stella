import { alpha } from "./color";

/**
 * Colours that stay the same in every theme and mode: ink and shades drawn over photos, video and
 * screenshots (which have their own colours, not the theme's), and a clear fill for windows and frames.
 */
export const fixed = {
  clear: "#00000000",
  white: "#ffffff",
  black: "#000000",
  /** The unread badge drawn on the Windows taskbar icon (outside the window, so not themed). */
  badge: "#e5484d",
  /** Black at `a` (0–1): a shade over media. */
  shade: (a: number) => alpha("#000000", a),
  /** White at `a` (0–1): ink over media. */
  light: (a: number) => alpha("#ffffff", a),
  /** Web pages' own canvas colours: white for a page that sets none, Chromium's dark canvas. */
  page: { light: "#ffffff", dark: "#121212" },
  /** Show Stella's recorder chrome: always dark, over whatever is on screen. */
  recorder: { panel: "#16161a", ink: "#f4f2ec", muted: "#a9a7a0", hint: "#7d7b75", red: "#e5372b", mark: "#ff3b30" },
  /** The update transition's label over a frosted snapshot of the app, by the snapshot's mode. */
  update: { light: "#1d1d1f", dark: "#f5f5f7" },
  /** A detached viewer window's first paint, before its own background reports in. */
  viewerWindow: "#101016",
} as const;
