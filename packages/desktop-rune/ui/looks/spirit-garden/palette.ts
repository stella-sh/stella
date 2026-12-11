import type { ThemeColors } from "@stella/theme";
import type { FarPaint } from "./far";
import type { NearPaint } from "./near";

/** The garden's paint box: a summer afternoon and the same garden at night. */
export type Garden = {
  far: FarPaint;
  near: NearPaint;
  /** The light a lit lantern throws. */
  lamplight: string;
  /** What drifts on the air: petals by day, and at night the things that glow. */
  petals: string[];
  seedFluff: string;
  firefly: string;
  /** A garden spirit's body, its shade, its cap, the cap's highlight, its eyes and its blush. */
  spirit: { body: string; shade: string; cap: string[]; capLight: string[]; eye: string; blush: string };
  dragonfly: { body: string; wing: string };
};

export const DAY: Garden = {
  far: {
    night: false,
    sky: ["#7fb5d8", "#a9d0e3", "#dcebdc", "#f5eed6"],
    cloud: ["#fffef8", "#f8f5ea", "#cdd8de", "#b4c2d3", "#f3e6cc"],
    hills: ["#a7c4d0", "#96bcb6", "#8fb58c", "#7fa871"],
    hillLight: "#e4edc0",
    hillShade: "#4f7a68",
    meadow: ["#bfd38c", "#a9c676", "#d6de9a"],
    meadowLight: "#eef0b4",
    copse: ["#4f7a55", "#6f9a5e", "#a9c873"],
    specks: ["#fffaf0", "#fffaf0", "#f6c1c4", "#f5df85"],
    bloom: "#fff3cf",
  },
  near: {
    night: false,
    leaf: ["#2c5140", "#3d6c48", "#588a50", "#84ae5e", "#bcd676"],
    bark: ["#5a4838", "#93795a", "#3a2f27"],
    blossom: ["#d9788a", "#f3b6c0", "#fbdde0"],
    grass: ["#3b6644", "#4f804a", "#71a053", "#9bc260", "#d0e183"],
    seed: "#e6d59a",
    moss: ["#44663f", "#62864c", "#8fae62"],
    earth: ["#7d6a4d", "#5c4c38"],
    stone: ["#6f746d", "#a2a698", "#cfd0bf"],
    petals: { daisy: "#fffaf0", eye: "#f2c84b", poppy: "#e07a56", bell: "#7fa9d6", cosmos: "#f2a7bd" },
    rim: "#fff6c8",
    flame: "#ffc866",
  },
  lamplight: "#ffd58a",
  petals: ["#f6bcc6", "#fbdde0", "#f3a9b8", "#fff4e4"],
  seedFluff: "#fffdf2",
  firefly: "#fff2a8",
  spirit: { body: "#fbf3dc", shade: "#e5d6b4", cap: ["#8a6a4a", "#6f8f55", "#d98a6a"], capLight: ["#b08e68", "#9bbf6c", "#f0b396"], eye: "#3a3327", blush: "#f1a9a0" },
  dragonfly: { body: "#3f7f8c", wing: "#eaf6f4" },
};

export const NIGHT: Garden = {
  far: {
    night: true,
    sky: ["#0b1a2c", "#12283b", "#1b3b49", "#2a5356"],
    cloud: ["#5f7f8e", "#34525f", "#223a4b", "#1a2d3e", "#2c4754"],
    hills: ["#1c3a48", "#17353f", "#143237", "#112d2f"],
    hillLight: "#3f6c68",
    hillShade: "#0a1c20",
    meadow: ["#163633", "#12302c", "#1d443b"],
    meadowLight: "#2b5a4a",
    copse: ["#0b2022", "#12302e", "#2a5a4c"],
    specks: ["#d9f7c4", "#bfeee0", "#ffe9a8", "#bfeee0"],
    bloom: "#bfe3dc",
  },
  near: {
    night: true,
    leaf: ["#0b1d22", "#11292c", "#183a38", "#27564a", "#4f8a70"],
    bark: ["#141a1c", "#2c3a3a", "#0a0f11"],
    blossom: ["#c98aa8", "#f1c4dc", "#fff0f6"],
    grass: ["#0d2526", "#143434", "#1c4741", "#2c6352", "#63a183"],
    seed: "#a9c7a8",
    moss: ["#0f2a28", "#18403a", "#2c5e4c"],
    earth: ["#22302c", "#141e1c"],
    stone: ["#25302f", "#3d4d4b", "#6a807b"],
    petals: { daisy: "#e9fff4", eye: "#ffe08a", poppy: "#ff9f86", bell: "#a9d4ff", cosmos: "#ffc4de" },
    rim: "#d6fff0",
    flame: "#ffcc6e",
  },
  lamplight: "#ffc878",
  petals: ["#f1c4dc", "#d6fff0", "#fff0f6"],
  seedFluff: "#d6fff0",
  firefly: "#e9ff9a",
  spirit: { body: "#e6eede", shade: "#a9bfb4", cap: ["#5d5648", "#4f7a60", "#b0705c"], capLight: ["#857c68", "#7fb08c", "#d99a86"], eye: "#16201e", blush: "#e39a9a" },
  dragonfly: { body: "#8fd0c8", wing: "#d6fff0" },
};

/** Paper, ink and wash for the interface by day. */
export const PAPER_DAY: ThemeColors = {
  background: "#f6f0de",
  backgroundWeak: "#efe8d3",
  backgroundStrong: "#fbf7ea",
  foreground: "#353a2b",
  foregroundWeak: "#6a6d58",
  foregroundStrong: "#252a1e",
  primary: "#5f8350",
  primaryForeground: "#fdfaf0",
  success: "#5f8a4c",
  warning: "#c08a2c",
  error: "#b9523c",
  info: "#4f86a8",
  interactive: "#3f7d68",
  border: "#d9cfb2",
  borderWeak: "#e6ddc4",
  borderStrong: "#c2b693",
  card: "#fbf7ea",
  cardForeground: "#353a2b",
  muted: "#ebe4cc",
  mutedForeground: "#6a6d58",
  accent: "#dfe6c8",
  accentForeground: "#2f3a26",
};

/** The same paper by lantern light. */
export const PAPER_NIGHT: ThemeColors = {
  background: "#17252a",
  backgroundWeak: "#132024",
  backgroundStrong: "#1e3035",
  foreground: "#ece7d2",
  foregroundWeak: "#a9b3a4",
  foregroundStrong: "#f8f3df",
  primary: "#a3c48c",
  primaryForeground: "#13231c",
  success: "#8fc27a",
  warning: "#e8b860",
  error: "#ee8a72",
  info: "#8cc0dc",
  interactive: "#9fd6b8",
  border: "#2f4448",
  borderWeak: "#25383c",
  borderStrong: "#42595c",
  card: "#1e3035",
  cardForeground: "#ece7d2",
  muted: "#22363a",
  mutedForeground: "#a9b3a4",
  accent: "#294238",
  accentForeground: "#e4eed6",
};

/** What the interface's paper is made of and painted with. */
export type Inks = {
  paper: string;
  /** Paper under the pointer. */
  paperWarm: string;
  /** The user's words: a sage wash and the pigment pooled at its edge. */
  sage: string;
  sagePooled: string;
  /** The wash that rises from the foot of a reply. */
  wash: string;
  /** A painted header band. */
  band: string;
  /** The thin line painted inside a card's edge. */
  line: string;
  /** A brush stroke under the composer's words. */
  stroke: string;
  moss: string;
  mossPooled: string;
  /** What a sheet's tone is multiplied by where paper tooth darkens it. */
  tooth: string;
  sprig: { stem: string; leaf: string; bloom: string; heart: string }[];
  /** A shadow's colour, as the "r,g,b" of an rgba(). */
  shade: string;
  /** The wish slips that hang from the bough, one tint each, and the pigment pooled at their edges. */
  slips: [string, string][];
  /** The pale board that hangs from the blossom branch, and its grain. */
  wood: string;
  grain: string;
  cord: string;
  /** Paper with a flame behind it, and the light it gives, as the "r,g,b" of an rgba(). */
  lamplit: string;
  glow: string;
};

export const INK_DAY: Inks = {
  paper: "#fbf7ea",
  paperWarm: "#f3edd8",
  sage: "#dbe6c4",
  sagePooled: "#a9c08c",
  wash: "#ead9a866",
  band: "#dde7c8",
  line: "#c9bf9c",
  stroke: "#9db487",
  moss: "#5f8350",
  mossPooled: "#476a3d",
  tooth: "#e6dcc0",
  sprig: [
    { stem: "#7d9068", leaf: "#8fab74", bloom: "#e9a9b4", heart: "#e0b95a" },
    { stem: "#7d9068", leaf: "#8fab74", bloom: "#fbf3df", heart: "#e3b64e" },
    { stem: "#7d9068", leaf: "#8fab74", bloom: "#9dbfe0", heart: "#f4ecd2" },
    { stem: "#7d9068", leaf: "#93ad78", bloom: "#e2a184", heart: "#e0b95a" },
  ],
  shade: "86,66,30",
  slips: [["#e3ecce", "#a9c08c"], ["#f7dedb", "#dba6a2"], ["#dbe9ef", "#9bbccb"], ["#f6e9c2", "#d3b874"]],
  wood: "#e6d2a6",
  grain: "#b3925f",
  cord: "#6b5a3e",
  lamplit: "#ffe9a8",
  glow: "255,205,110",
};

export const INK_NIGHT: Inks = {
  paper: "#1e3035",
  paperWarm: "#25393e",
  sage: "#2b4a41",
  sagePooled: "#4d7862",
  wash: "#35585270",
  band: "#27433f",
  line: "#3f585a",
  stroke: "#5f8a74",
  moss: "#a3c48c",
  mossPooled: "#c8e2b0",
  tooth: "#c4d2cc",
  sprig: [
    { stem: "#6f957c", leaf: "#6f9f82", bloom: "#e3a9c2", heart: "#f0d488" },
    { stem: "#6f957c", leaf: "#6f9f82", bloom: "#e4f4e6", heart: "#f0d488" },
    { stem: "#6f957c", leaf: "#6f9f82", bloom: "#a9cdee", heart: "#e4f4e6" },
    { stem: "#6f957c", leaf: "#74a386", bloom: "#f0a890", heart: "#f0d488" },
  ],
  shade: "0,10,12",
  slips: [["#2b4a41", "#4d7862"], ["#463a45", "#7d6072"], ["#28424f", "#4f7688"], ["#454430", "#7a7650"]],
  wood: "#33423c",
  grain: "#526860",
  cord: "#0d1a1c",
  lamplit: "#eccb7e",
  glow: "255,200,105",
};
