// The desktop app's colours (tokensFor("custom", mode) and chromeGlass in packages/desktop-rune/ui),
// as CSS variables. A demo follows `?theme=light|dark`; dark is the app's default look.

export type Mode = "dark" | "light";

const DARK = {
  bg: "#1c1c1e",
  "text-strong": "#f5f5f7",
  "text-base": "#d2d2d4",
  "text-weak": "#ababad",
  "text-weaker": "#89898b",
  border: "#38383a",
  primary: "#0a84ff",
  link: "#54aeff",
  assistant: "#3a3a3c",
  "assistant-text": "#f5f5f7",
  user: "#2871c9",
  "user-text": "#f2fbff",
  // Liquid Glass controls (tint #252527 under a 0.73 veil) and the composer (#2a2a2c).
  glass: "rgba(37, 37, 40, 0.84)",
  "glass-composer": "rgba(38, 38, 41, 0.88)",
  "glass-rim": "rgba(255, 255, 255, 0.075)",
  "glass-sheen": "rgba(255, 255, 255, 0.05)",
  "glass-shadow": "0 1px 3px rgba(0,0,0,0.22), 0 2px 7px -2px rgba(0,0,0,0.2)",
  // The activity panels the Stella bubble and the Inbox open into.
  panel: "rgba(31, 31, 34, 0.94)",
  "panel-rim": "rgba(255, 255, 255, 0.085)",
  "panel-shadow": "0 18px 40px -12px rgba(0,0,0,0.55), 0 2px 8px rgba(0,0,0,0.25)",
  hover: "rgba(255, 255, 255, 0.06)",
  "choice-fill": "rgba(255, 255, 255, 0.03)",
  "choice-press": "rgba(255, 255, 255, 0.09)",
  card: "#242427",
  "dot-ring": "#1c1c1e",
};

const LIGHT: typeof DARK = {
  bg: "#ffffff",
  "text-strong": "#1d1d1f",
  "text-base": "#464647",
  "text-weak": "#686869",
  "text-weaker": "#8e8e8f",
  border: "#d6d6d6",
  primary: "#0a84ff",
  link: "#0a84ff",
  assistant: "#e9e9ee",
  "assistant-text": "#1d1d1f",
  user: "#2871c9",
  "user-text": "#f2fbff",
  glass: "rgba(255, 255, 255, 0.8)",
  "glass-composer": "rgba(255, 255, 255, 0.86)",
  "glass-rim": "rgba(0, 0, 0, 0.085)",
  "glass-sheen": "rgba(255, 255, 255, 0)",
  "glass-shadow": "0 1px 2px rgba(0,0,0,0.05), 0 2px 6px -2px rgba(0,0,0,0.06)",
  panel: "rgba(255, 255, 255, 0.96)",
  "panel-rim": "rgba(0, 0, 0, 0.09)",
  "panel-shadow": "0 18px 40px -12px rgba(0,0,0,0.18), 0 2px 8px rgba(0,0,0,0.06)",
  hover: "rgba(0, 0, 0, 0.045)",
  "choice-fill": "rgba(0, 0, 0, 0.025)",
  "choice-press": "rgba(0, 0, 0, 0.07)",
  card: "#f6f6f8",
  "dot-ring": "#ffffff",
};

export function applyTheme(mode: Mode) {
  const root = document.documentElement;
  const vars = mode === "light" ? LIGHT : DARK;
  for (const [k, v] of Object.entries(vars)) root.style.setProperty(`--${k}`, v);
  root.style.colorScheme = mode;
  root.dataset.theme = mode;
}

export const v = (name: keyof typeof DARK) => `var(--${name})`;
