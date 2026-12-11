import type { ThemeColors } from "@stella/theme";

/** The interface's colours: cream paper, brown ink, warm teal; a lantern-lit indigo for the evening. */
export const PALETTE: { light: ThemeColors; dark: ThemeColors } = {
  light: {
    background: "#FBF3DA",
    backgroundWeak: "#FFF9E8",
    backgroundStrong: "#FFF8E4",
    foreground: "#5B4330",
    foregroundWeak: "#6A503C",
    foregroundStrong: "#4A3524",
    primary: "#0B8073",
    primaryForeground: "#FFFBEF",
    success: "#3F9A36",
    warning: "#C97A0A",
    error: "#D4493B",
    info: "#2F86C2",
    interactive: "#0B8073",
    border: "#E6D7B3",
    borderWeak: "#EFE4C6",
    borderStrong: "#D6C294",
    card: "#FFF9E8",
    cardForeground: "#5B4330",
    muted: "#F4E9C9",
    mutedForeground: "#6A503C",
    accent: "#FFD45A",
    accentForeground: "#5B4330",
  },
  dark: {
    background: "#232646",
    backgroundWeak: "#2A2E52",
    backgroundStrong: "#3A3E6E",
    foreground: "#F8EDD3",
    foregroundWeak: "#D2CBDD",
    foregroundStrong: "#FFF6E0",
    primary: "#45CDBA",
    primaryForeground: "#12302D",
    success: "#84D873",
    warning: "#FFC95C",
    error: "#FF8B7A",
    info: "#77C6F2",
    interactive: "#5EDCC9",
    border: "#474C7C",
    borderWeak: "#3A3F6A",
    borderStrong: "#5C629A",
    card: "#3A3E6E",
    cardForeground: "#F8EDD3",
    muted: "#444980",
    mutedForeground: "#D2CBDD",
    accent: "#FFC95C",
    accentForeground: "#3A2A1C",
  },
};

/** What the surfaces are made of, beyond the theme's own tokens. */
export type Paper = {
  /** Dialogue bubbles, the composer, cards. */
  cream: string;
  /** The darker edge under a cream piece: its thickness. */
  lip: string;
  /** The seam stitched inside menus and cards. */
  stitch: string;
  /** The user's bubble and its lip. */
  mint: string;
  mintLip: string;
  mintInk: string;
  /** The name tag. */
  tag: string;
  tagLip: string;
  tagInk: string;
  /** Soft tinted shadow under floating pieces. */
  shade: string;
  shadeDeep: string;
  /** App-icon tiles and their darker edges, in order. */
  tiles: readonly string[];
  tileLips: readonly string[];
  /** The row a menu or list is pointing at. */
  pick: string;
  /** Cream under the pointer. */
  backing: string;
  ink: string;
  inkSoft: string;
  inkFaint: string;
  teal: string;
  tealLip: string;
  sunny: string;
  sunnyLip: string;
  coral: string;
  leaf: string;
};

export const PAPER: { light: Paper; dark: Paper } = {
  light: {
    cream: "#FFF9E8",
    lip: "#E9D9B0",
    stitch: "#DCC99B",
    mint: "#C6F0E2",
    mintLip: "#9FDCC8",
    mintInk: "#27534A",
    tag: "#FF9D6C",
    tagLip: "#E67F4E",
    tagInk: "#5A2F14",
    shade: "#7A552A22",
    shadeDeep: "#7A552A38",
    tiles: ["#FFDC73", "#FFB3A2", "#A9DEF3", "#B8E8A7", "#D9C6F3", "#FFCB8E"],
    tileLips: ["#EBBF45", "#EE8E7B", "#7FC4E0", "#8FCF7C", "#B9A0E0", "#EBA862"],
    pick: "#D9F3E6",
    backing: "#FFF0C9",
    ink: "#5B4330",
    inkSoft: "#6A503C",
    inkFaint: "#6E533C",
    teal: "#0B8073",
    tealLip: "#075C53",
    sunny: "#FFD45A",
    sunnyLip: "#EBB93A",
    coral: "#FF8F7A",
    leaf: "#7CC96B",
  },
  dark: {
    cream: "#3A3E6E",
    lip: "#20234A",
    stitch: "#666CA6",
    mint: "#1F5C5A",
    mintLip: "#164745",
    mintInk: "#E6FBF3",
    tag: "#FFB25E",
    tagLip: "#D98A38",
    tagInk: "#4A2A0E",
    shade: "#0A0C2455",
    shadeDeep: "#0A0C2480",
    tiles: ["#6E5C25", "#7C4239", "#30568C", "#2F6C4A", "#5C468A", "#7B5431"],
    tileLips: ["#4E4118", "#5A2C26", "#203C66", "#1F4D32", "#42306A", "#5A3A1E"],
    pick: "#4A5088",
    backing: "#444980",
    ink: "#F8EDD3",
    inkSoft: "#D2CBDD",
    inkFaint: "#C9C2D6",
    teal: "#45CDBA",
    tealLip: "#2A9F90",
    sunny: "#FFC95C",
    sunnyLip: "#D49B32",
    coral: "#FF8B7A",
    leaf: "#84D873",
  },
};

export type Season = "spring" | "summer" | "autumn" | "winter";

/** The scene's colours for a mode. */
export type Scene = {
  night: boolean;
  sky: [string, string, string];
  cloud: string;
  cloudShade: string;
  orb: string;
  orbHalo: string;
  hillFar: string;
  hillNear: string;
  grass: string;
  grassShade: string;
  grassWeave: string;
  snow: string;
  snowShade: string;
  snowCast: string;
  grassEdge: string;
  sand: string;
  sandWet: string;
  water: string;
  waterDeep: string;
  foam: string;
  fish: string;
  crown: string;
  crownLight: string;
  crownDark: string;
  trunk: string;
  trunkDark: string;
  fruit: string;
  fruitLight: string;
  wood: string;
  woodDark: string;
  woodLight: string;
  post: string;
  mail: string;
  mailDark: string;
  flag: string;
  petals: readonly string[];
  flowerHeart: string;
  stem: string;
  sparkle: string;
  wings: readonly [string, string][];
  balloon: readonly string[];
  gift: string;
  giftDark: string;
  ribbon: string;
  glow: string;
  shadow: string;
};

export const SCENE: { light: Scene; dark: Scene } = {
  light: {
    night: false,
    sky: ["#A9E2F0", "#D6F2EC", "#FFF4D2"],
    cloud: "#FFFFFF",
    cloudShade: "#DDF1F5",
    orb: "#FFE27A",
    orbHalo: "#FFF3B8",
    hillFar: "#C3EAC0",
    hillNear: "#A9E0A2",
    grass: "#A0E384",
    grassShade: "#8ED873",
    grassWeave: "#96DD7A",
    snow: "#FFFFFF",
    snowShade: "#D5E8F8",
    snowCast: "#4C9DB0",
    grassEdge: "#C2F0A6",
    sand: "#F8E6AE",
    sandWet: "#EBD592",
    water: "#7FDAD3",
    waterDeep: "#5CC7C4",
    foam: "#FFFFFF",
    fish: "#2E8E93",
    crown: "#5DBB63",
    crownLight: "#7CD277",
    crownDark: "#46A257",
    trunk: "#A9744A",
    trunkDark: "#8B5C38",
    fruit: "#FF8A5C",
    fruitLight: "#FFB48F",
    wood: "#C9966A",
    woodDark: "#A9744A",
    woodLight: "#E2B88E",
    post: "#F4EFE3",
    mail: "#FF8F7A",
    mailDark: "#E3705C",
    flag: "#FFD45A",
    petals: ["#FF9C8A", "#FFD45A", "#FFFFFF", "#F6A8D8", "#9FD3F5"],
    flowerHeart: "#FFC83D",
    stem: "#4FAE57",
    sparkle: "#FFE98A",
    wings: [
      ["#FFE066", "#FFB238"],
      ["#A8DDF8", "#5EB6E8"],
      ["#FFC1DC", "#F58CBB"],
    ],
    balloon: ["#FF8F7A", "#FFD45A", "#7FCFF0", "#B5E6A4"],
    gift: "#FFF4D6",
    giftDark: "#EAD9A8",
    ribbon: "#FF8F7A",
    glow: "#FFE9A0",
    shadow: "#2F6B3A",
  },
  dark: {
    night: true,
    sky: ["#171B45", "#2A2C68", "#5D4A86"],
    cloud: "#4A4C8C",
    cloudShade: "#3A3C78",
    orb: "#FFF3CF",
    orbHalo: "#FFF3CF",
    hillFar: "#2D3F73",
    hillNear: "#284A6B",
    grass: "#1F5E57",
    grassShade: "#1A5350",
    grassWeave: "#1C5853",
    snow: "#CFD6F2",
    snowShade: "#99A3D6",
    snowCast: "#10163A",
    grassEdge: "#2E7A68",
    sand: "#514D78",
    sandWet: "#454270",
    water: "#234B7A",
    waterDeep: "#1C3D6B",
    foam: "#BFD9F5",
    fish: "#122B55",
    crown: "#1F6D5C",
    crownLight: "#2D8870",
    crownDark: "#17564C",
    trunk: "#5C4660",
    trunkDark: "#48354E",
    fruit: "#E8825F",
    fruitLight: "#F5A888",
    wood: "#7A5F78",
    woodDark: "#5C4660",
    woodLight: "#967A92",
    post: "#B8B4D2",
    mail: "#D97F78",
    mailDark: "#B5635F",
    flag: "#FFC95C",
    petals: ["#D98A86", "#E6C36A", "#D9DAF0", "#C891BC", "#8FB4DE"],
    flowerHeart: "#F2C14E",
    stem: "#2E8A6A",
    sparkle: "#FFF0A8",
    wings: [
      ["#FFE9A0", "#E8B84E"],
      ["#BFE0FF", "#7FB2E8"],
      ["#F5C4E0", "#D48CB8"],
    ],
    balloon: ["#E8857A", "#EBC55E", "#7FBFE0", "#9AD490"],
    gift: "#E9DFC6",
    giftDark: "#C4B696",
    ribbon: "#E8857A",
    glow: "#FFD27A",
    shadow: "#0C2A33",
  },
};

/** The season outside (northern months): a few touches in the scene follow it. */
export function seasonOf(date: Date): Season {
  const month = date.getMonth();
  if (month >= 2 && month <= 4) return "spring";
  if (month >= 5 && month <= 7) return "summer";
  if (month >= 8 && month <= 10) return "autumn";
  return "winter";
}

/** What drifts down now and then, by season. */
export function driftColors(season: Season, s: Scene): readonly string[] {
  if (season === "spring") return s.night ? ["#E6B4D2", "#F2D0E2"] : ["#FFC1DC", "#FFDDEB", "#FFFFFF"];
  if (season === "autumn") return s.night ? ["#D98A4E", "#C9643E", "#E0B04E"] : ["#FF9A4D", "#E8663C", "#FFC83D"];
  if (season === "winter") return s.night ? ["#E6ECFF", "#FFFFFF"] : ["#FFFFFF", "#F2FBFF"];
  return [s.crownLight, s.crown];
}
