import { FAR_H, FAR_W, paintFar } from "./far";
import { paintBank, paintBranch, paintCanopy, paintFlower, paintLantern, paintSpray, paintTuft, TUFT_KINDS, type FlowerKind } from "./near";
import { n, rng } from "./paint";
import { DAY, NIGHT, type Garden } from "./palette";

export const FLOWER_KINDS: readonly FlowerKind[] = ["daisy", "poppy", "bell", "cosmos"];

/** Every painted piece of the garden for one time of day, as SVG documents. */
export type Art = {
  garden: Garden;
  far: string;
  /** The distance without its brushwork: laid in at once while the finished painting is made. */
  wash: string;
  canopy: string;
  branch: string;
  sprays: string[];
  banks: [string, string];
  lantern: { dark: string; lit: string };
  tufts: string[];
  flowers: Record<FlowerKind, { bud: string; open: string }>;
  /** Soft light: the lantern's, and what a night flower gives off. */
  lamp: string;
  halo: string;
  /** A cloud's shadow on the meadow by day, a drift of mist at night. */
  shadow: string;
  /** Sun that has come through the leaves, in two scatterings. */
  dapples: [string, string];
};

export const GLOW = 100;
export const SHADOW = { w: 300, h: 90 };
export const DAPPLE = { w: 420, h: 300 };

const glow = (tone: string, strength: number) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${GLOW} ${GLOW}" width="${GLOW}" height="${GLOW}"><defs><radialGradient id="g"><stop offset="0" stop-color="${tone}" stop-opacity="${strength}"/><stop offset=".35" stop-color="${tone}" stop-opacity="${strength * 0.42}"/><stop offset="1" stop-color="${tone}" stop-opacity="0"/></radialGradient></defs><circle cx="50" cy="50" r="50" fill="url(#g)"/></svg>`;

function dapple(seed: number, tone: string): string {
  const r = rng(seed);
  let spots = "";
  for (let i = 0; i < 15; i++) {
    const [x, y] = [20 + r() * 380, 196 + r() * 92];
    spots += `<ellipse cx="${n(x)}" cy="${n(y)}" rx="${n(16 + r() * 22)}" ry="${n(4 + r() * 5)}" transform="rotate(${n(-10 + r() * 8)} ${n(x)} ${n(y)})" fill="url(#g)"/>`;
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${DAPPLE.w} ${DAPPLE.h}" width="${DAPPLE.w}" height="${DAPPLE.h}"><defs><radialGradient id="g"><stop offset="0" stop-color="${tone}" stop-opacity=".5"/><stop offset=".6" stop-color="${tone}" stop-opacity=".22"/><stop offset="1" stop-color="${tone}" stop-opacity="0"/></radialGradient></defs>${spots}</svg>`;
}

const painted: { day?: Art; night?: Art } = {};

/** The garden's paintings for day or night; painted on first use, then kept. */
export function gardenArt(night: boolean): Art {
  const key = night ? "night" : "day";
  const kept = painted[key];
  if (kept) return kept;
  const garden = night ? NIGHT : DAY;
  const far = paintFar(garden.far);
  const flowers = {} as Art["flowers"];
  for (const kind of FLOWER_KINDS) flowers[kind] = { bud: paintFlower(garden.near, kind, false), open: paintFlower(garden.near, kind, true) };
  const art: Art = {
    garden,
    far,
    wash: far.replace(/ (?:filter|mask)="url\(#[a-z-]+\)"/g, "").replace(/<rect[^>]*url\(#drag\)[^>]*>/, ""),
    canopy: paintCanopy(garden.near),
    branch: paintBranch(garden.near),
    sprays: [paintSpray(garden.near, 0), paintSpray(garden.near, 1), paintSpray(garden.near, 2), paintSpray(garden.near, 3, true), paintSpray(garden.near, 4, true)],
    banks: [paintBank(garden.near, -1), paintBank(garden.near, 1)],
    lantern: { dark: paintLantern(garden.near, false), lit: paintLantern(garden.near, true) },
    tufts: Array.from({ length: TUFT_KINDS }, (_, kind) => paintTuft(garden.near, kind)),
    flowers,
    lamp: glow(garden.lamplight, night ? 0.62 : 0.5),
    halo: glow(garden.near.rim, 0.5),
    shadow: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${SHADOW.w} ${SHADOW.h}" width="${SHADOW.w}" height="${SHADOW.h}"><defs><radialGradient id="g"><stop offset="0" stop-color="${night ? garden.far.bloom : "#2c4a3a"}" stop-opacity="${night ? 0.1 : 0.2}"/><stop offset=".6" stop-color="${night ? garden.far.bloom : "#2c4a3a"}" stop-opacity="${night ? 0.05 : 0.11}"/><stop offset="1" stop-color="${night ? garden.far.bloom : "#2c4a3a"}" stop-opacity="0"/></radialGradient></defs><ellipse cx="150" cy="45" rx="150" ry="45" fill="url(#g)"/></svg>`,
    dapples: [dapple(3, garden.near.rim), dapple(8, garden.near.rim)],
  };
  painted[key] = art;
  return art;
}

export const blank = (w: number, h: number) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}"/>`;
export { FAR_H, FAR_W };
