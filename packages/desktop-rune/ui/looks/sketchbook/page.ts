import type { ThemeColors } from "@stella/theme";
import type { Tokens } from "../../theme/tokens";

/** What the sketchbook is drawn with: a day page in ink and markers, a night page in gel pen and chalk. */
export type Page = {
  paper: string;
  /** A loose sheet laid on the page (notes, menus, the composer). */
  sheet: string;
  ink: string;
  pencil: string;
  /** The dot grid and the page's fibres. */
  grid: string;
  fibre: string;
  /** The ruled margin. */
  margin: string;
  /** The highlighter behind hovered and chosen things. */
  marker: string;
  markerOpacity: number;
  /** The wash on what you press to go: the send button, a primary button. */
  wash: string;
  washShade: string;
  /** The user's note and what is written on it. */
  note: string;
  noteInk: string;
  /** The line round the note, which has to show against the note itself on a dark page. */
  noteEdge: string;
  sticky: string;
  /** The panel code is written in. */
  code: string;
  tape: string;
  /** An index tab at rest. */
  tab: string;
  ring: string;
  ringShine: string;
  hole: string;
  /** The pale fibre a torn edge shows. */
  torn: string;
  /** The ink of a rubber stamp. */
  stamp: string;
  /** The colours a doodle may be drawn in besides ink. */
  crayons: readonly string[];
  stain: string;
};

const DAY: Page = {
  paper: "#f3eee0",
  sheet: "#fdfaf0",
  ink: "#27231f",
  pencil: "#8a8275",
  grid: "#cfc7b3",
  fibre: "#8d8168",
  margin: "#e38577",
  marker: "#ffe14d",
  markerOpacity: 0.62,
  wash: "#7fb0f2",
  washShade: "#3f6fd0",
  note: "#ffe97a",
  noteInk: "#27231f",
  noteEdge: "#27231f",
  sticky: "#fff4b0",
  code: "#f3eedf",
  tape: "#e9dfb8",
  tab: "#e9dfb8",
  ring: "#77746d",
  ringShine: "#e9e6dd",
  hole: "#bdb49e",
  torn: "#ffffff",
  stamp: "#bf4a3c",
  crayons: ["#d9482f", "#2f62d0", "#2e9160", "#e0962a", "#8a4fc0"],
  stain: "#8a5a2b",
};

const NIGHT: Page = {
  paper: "#16171b",
  sheet: "#1e2025",
  ink: "#f2ede1",
  pencil: "#8f8d87",
  grid: "#34363d",
  fibre: "#c9c5ba",
  margin: "#c0626c",
  marker: "#ffe45c",
  markerOpacity: 0.24,
  wash: "#86b4ff",
  washShade: "#cfe1ff",
  note: "#f4dc6a",
  noteInk: "#24211c",
  noteEdge: "#6a560c",
  sticky: "#2a2a22",
  code: "#17181c",
  tape: "#77735f",
  tab: "#3d3d38",
  ring: "#85878e",
  ringShine: "#e4e6ec",
  hole: "#0b0c0e",
  torn: "#3a3d46",
  stamp: "#ec8b80",
  crayons: ["#ff8a7a", "#86b4ff", "#7ee0a8", "#ffd166", "#d5a6ff"],
  stain: "#b08a5a",
};

export const page = (t: Tokens): Page => (t.dark ? NIGHT : DAY);

export const PALETTE: { light: ThemeColors; dark: ThemeColors } = {
  light: {
    background: DAY.paper,
    backgroundWeak: "#ebe5d5",
    backgroundStrong: DAY.sheet,
    foreground: "#2b2723",
    foregroundWeak: "#665f55",
    foregroundStrong: "#161311",
    primary: DAY.wash,
    primaryForeground: "#171c26",
    success: "#27804f",
    warning: "#b5760f",
    error: "#c93f2a",
    info: "#2b59c3",
    interactive: "#2b59c3",
    border: "#b5ad9b",
    borderWeak: "#d4cdbb",
    borderStrong: "#7d766a",
    card: DAY.sheet,
    cardForeground: "#2b2723",
    muted: "#e8e2d1",
    mutedForeground: "#665f55",
    accent: DAY.marker,
    accentForeground: "#27231f",
  },
  dark: {
    background: NIGHT.paper,
    backgroundWeak: "#1b1c21",
    backgroundStrong: NIGHT.sheet,
    foreground: "#ece7db",
    foregroundWeak: "#a9a59b",
    foregroundStrong: "#fbf7ec",
    primary: NIGHT.wash,
    primaryForeground: "#10141c",
    success: "#7ee0a8",
    warning: "#ffd166",
    error: "#ff8a7a",
    info: "#86b4ff",
    interactive: "#8fbaff",
    border: "#4a4c54",
    borderWeak: "#303238",
    borderStrong: "#7c7e86",
    card: NIGHT.sheet,
    cardForeground: "#ece7db",
    muted: "#24262b",
    mutedForeground: "#a9a59b",
    accent: NIGHT.marker,
    accentForeground: "#24211c",
  },
};
