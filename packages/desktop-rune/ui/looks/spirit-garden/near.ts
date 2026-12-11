import { between, blade, blob, brushes, dab, edged, frayed, leaf, limb, n, path, pick, rng, svg, type Point, type Rand } from "./paint";

/** The garden up close: the tree that frames the window, the blossom branch, the mossy banks, the lantern, grass and flowers. */
export type NearPaint = {
  night: boolean;
  /** Foliage from deepest shade to sunlit. */
  leaf: [string, string, string, string, string];
  bark: [string, string, string];
  blossom: [string, string, string];
  /** Grass from its roots to its sunlit tips. */
  grass: [string, string, string, string, string];
  seed: string;
  moss: [string, string, string];
  earth: [string, string];
  stone: [string, string, string];
  /** Flower heads: daisy, its eye, poppy, bell, cosmos. */
  petals: { daisy: string; eye: string; poppy: string; bell: string; cosmos: string };
  /** What a flower's edge catches: sun by day, its own light at night. */
  rim: string;
  flame: string;
};

const TAU = Math.PI * 2;

/** A mass of leaves: a little shade at its heart, then the leaves themselves from the dark side to the lit one, so its outline is all leaf. */
function clump(r: Rand, p: NearPaint, cx: number, cy: number, size: number, sun: number, droop = 0.5, flowers = 0, sparse = 1): string {
  let out = path(blob(r, cx + size * 0.05, cy + size * 0.06, size * 0.74, size * 0.62, 0.26, 10), p.leaf[0], 0.92);
  const leaves: { lit: number; d: string }[] = [];
  const count = Math.round(size * 2.3 * sparse);
  for (let i = 0; i < count; i++) {
    const a = r() * TAU;
    const reach = size * r() ** 0.62 * 1.12;
    const [ux, uy] = [Math.cos(a), Math.sin(a)];
    const lit = ((-ux * 0.55 - uy * 0.83) * (reach / size) + 1) / 2 + between(r, -0.12, 0.12);
    const length = Math.min(21, Math.max(9, size * between(r, 0.22, 0.4)));
    const angle = Math.atan2(uy + droop, ux) + between(r, -0.8, 0.8);
    leaves.push({ lit, d: leaf(cx + ux * reach, cy + uy * reach * 0.84, length, length * between(r, 0.3, 0.46), angle) });
  }
  leaves.sort((a, b) => a.lit - b.lit);
  for (const { lit, d } of leaves) {
    const chance = r();
    const tone = lit > 0.64 && chance < sun ? (chance < sun * 0.42 ? 4 : 3) : lit > 0.42 ? (chance < 0.62 ? 2 : chance < 0.9 ? 1 : 3) : chance < 0.55 ? 1 : chance < 0.9 ? 0 : 2;
    out += path(d, p.leaf[tone]);
  }
  for (let i = 0; i < flowers; i++) {
    const a = r() * TAU;
    const reach = size * Math.sqrt(r()) * 1.05;
    out += bloom(r, p, cx + Math.cos(a) * reach, cy + Math.sin(a) * reach * 0.86, between(r, 4.6, 7.2));
  }
  return out;
}

/** One five-petalled blossom. */
function bloom(r: Rand, p: NearPaint, x: number, y: number, size: number): string {
  let out = "";
  const turn = r() * TAU;
  const tone = pick(r, [p.blossom[1], p.blossom[1], p.blossom[2]]);
  for (let i = 0; i < 5; i++) out += path(leaf(x, y, size, size * 0.46, turn + (i / 5) * TAU, 0.9), tone);
  return `${out}<circle cx="${n(x)}" cy="${n(y)}" r="${n(size * 0.22)}" fill="${p.blossom[0]}"/>`;
}

const frame = (w: number, h: number, seed: number, body: string) => svg(w, h, brushes(seed), body);

export const CANOPY = { w: 520, h: 580 };

/** The old tree at the window's left edge and the bough it holds over the top of the garden. */
export function paintCanopy(p: NearPaint): string {
  const r = rng(19);
  const trunk: Point[] = [[-96, 600], [-52, 480], [-12, 366], [28, 262], [62, 172], [120, 104], [204, 66], [300, 54], [392, 66]];
  const fork: Point[] = [[22, 310], [58, 276], [100, 262], [142, 268]];
  const twig: Point[] = [[120, 104], [150, 138], [166, 176]];
  const twig2: Point[] = [[250, 58], [270, 92], [280, 124]];
  let wood = path(limb(trunk, 84, 7), p.bark[0]) + path(limb(fork, 22, 4), p.bark[0]) + path(limb(twig, 10, 3), p.bark[0]) + path(limb(twig2, 8, 2.5), p.bark[0]);
  wood += path(limb(trunk.map(([x, y]) => [x + 16, y + 4] as Point), 30, 3), p.bark[2], 0.5);
  wood += path(limb(trunk.map(([x, y]) => [x - 9, y - 8] as Point), 16, 2), p.bark[1], 0.55);
  for (let i = 0; i < 40; i++) {
    const at = pick(r, trunk.slice(0, 5));
    wood += path(dab(at[0] + between(r, -30, 26), at[1] + between(r, -50, 50), between(r, 16, 44), between(r, 1.4, 3.4), 1.36 + between(r, -0.2, 0.2)), pick(r, [p.bark[2], p.bark[2], p.bark[1]]), between(r, 0.3, 0.6));
  }
  for (let i = 0; i < 16; i++) wood += path(blob(r, between(r, -10, 30), between(r, 300, 580), between(r, 5, 13), between(r, 9, 22), 0.3, 7), p.moss[r() < 0.5 ? 1 : 2], between(r, 0.5, 0.85));

  const clumps: [number, number, number, number][] = [];
  for (let i = 0; i < 9; i++) clumps.push([-10 + i * 54 + between(r, -10, 10), between(r, -4, 26) + i * 3, between(r, 52, 66) - i * 2.2, 0.45 + i * 0.05]);
  for (let i = 0; i < 8; i++) clumps.push([10 + i * 56 + between(r, -12, 12), between(r, 56, 84) + (i > 5 ? 14 : 0), between(r, 42, 54) - i * 1.6, 0.5 + i * 0.05]);
  for (let i = 0; i < 6; i++) clumps.push([between(r, -14, 20) + (i % 2) * 34, 120 + i * 44, between(r, 40, 54) - i * 2.4, 0.3]);
  clumps.push([150, 132, 40, 0.6], [228, 118, 34, 0.7], [316, 122, 32, 0.8], [392, 132, 26, 0.9], [150, 268, 40, 0.55], [100, 258, 32, 0.5], [172, 186, 30, 0.6], [284, 134, 26, 0.8], [448, 96, 24, 0.9]);
  clumps.sort((a, b) => a[3] - b[3] + (a[1] - b[1]) * 0.002);
  let green = "";
  for (const [x, y, size, sun] of clumps) green += clump(r, p, x, y, size, sun);
  let glints = "";
  for (let i = 0; i < 60; i++) {
    const [x, y, size] = pick(r, clumps);
    const a = between(r, -2.7, -0.5);
    glints += path(leaf(x + Math.cos(a) * size * between(r, 0.5, 1.05), y + Math.sin(a) * size * between(r, 0.4, 0.95), between(r, 7, 12), between(r, 2, 3.6), between(r, 0, TAU)), p.rim, between(r, 0.45, 0.85));
  }
  return frame(CANOPY.w, CANOPY.h, 23, frayed(wood) + frayed(green + glints));
}

export const SPRAY = { w: 150, h: 200 };

/** A loose spray of leaves that hangs free of the bough and moves in the breeze. It hangs from the middle of its top edge. */
export function paintSpray(p: NearPaint, kind: number, blossoms = false): string {
  const r = rng(101 + kind * 13 + (blossoms ? 500 : 0));
  const sway = between(r, -18, 18);
  const stem: Point[] = [[75, -4], [75 + sway * 0.3, 44], [75 + sway * 0.8, 96], [75 + sway, 150]];
  let out = path(limb(stem, 5, 1.6), p.bark[0]);
  const drops = blossoms ? [[0.26, 20, 0.7], [0.56, 24, 0.8], [0.88, 20, 0.9]] : [[0.22, 22, 0.7], [0.52, 28, 0.8], [0.84, 24, 0.9]];
  for (const [u, size, sun] of drops) {
    const x = 75 + sway * u! + between(r, -8, 8);
    out += clump(r, p, x, 150 * u! + 14, size! * between(r, 0.9, 1.1), sun!, 1, blossoms ? 9 : 0, blossoms ? 0.62 : 1);
  }
  return frame(SPRAY.w, SPRAY.h, 31 + kind, frayed(out));
}

export const BRANCH = { w: 460, h: 320 };

/** The blossom branch that reaches in from the top right. */
export function paintBranch(p: NearPaint): string {
  const r = rng(57);
  const main: Point[] = [[474, 10], [400, 40], [326, 78], [256, 104], [186, 114], [120, 138]];
  const off: Point[] = [[360, 60], [334, 112], [298, 156], [270, 204]];
  const off2: Point[] = [[278, 98], [236, 70], [190, 58]];
  const off3: Point[] = [[420, 32], [432, 84], [420, 130]];
  let wood = path(limb(main, 24, 3), p.bark[0]) + path(limb(off, 10, 2.5), p.bark[0]) + path(limb(off2, 7, 2), p.bark[0]) + path(limb(off3, 9, 2.5), p.bark[0]);
  wood += path(limb(main.map(([x, y]) => [x - 2, y - 5] as Point), 7, 1), p.bark[1], 0.55);
  const clumps: [number, number, number, number, number][] = [
    [452, 0, 50, 0.8, 8], [384, 26, 42, 0.8, 12], [318, 60, 36, 0.8, 13], [250, 90, 32, 0.8, 13], [180, 104, 30, 0.85, 13], [118, 134, 26, 0.9, 12],
    [342, 116, 30, 0.7, 12], [300, 160, 28, 0.7, 11], [268, 208, 24, 0.75, 10], [226, 66, 24, 0.85, 10], [186, 54, 20, 0.9, 9], [432, 84, 34, 0.6, 10], [420, 136, 26, 0.7, 10],
  ];
  let green = "";
  for (const [x, y, size, sun, flowers] of clumps) green += clump(r, p, x, y, size, sun, 0.4, flowers, 0.62);
  return frame(BRANCH.w, BRANCH.h, 37, frayed(wood+green));
}

export const BANK = { w: 480, h: 210 };

/** A mossy bank in a bottom corner, with stepping stones leading off it. `side` -1 is the left corner, 1 the right. */
export function paintBank(p: NearPaint, side: -1 | 1): string {
  const r = rng(side < 0 ? 71 : 83);
  const flip = (x: number) => (side < 0 ? x : BANK.w - x);
  const top: Point[] = [];
  for (let i = 0; i <= 12; i++) {
    const u = i / 12;
    top.push([flip(u * BANK.w), 70 + 126 * u ** 1.5 + Math.sin(u * 9 + side) * 5 - (u < 0.25 ? 12 : 0)]);
  }
  const ground = `M${n(flip(-20))} ${BANK.h + 10}L${n(flip(-20))} ${n(top[0]![1])}${top.map(([x, y]) => `L${n(x)} ${n(y)}`).join("")}L${n(flip(BANK.w))} ${BANK.h + 10}Z`;
  let out = edged(path(ground, p.moss[0]));
  let moss = "";
  for (let i = 0; i < 150; i++) {
    const u = r() ** 1.3 * 0.94;
    const x = u * BANK.w;
    const y = 70 + 126 * u ** 1.5 + between(r, 2, 80);
    if (y > BANK.h + 6) continue;
    const depth = between(r, 0, 1);
    moss += path(blob(r, flip(x), y, between(r, 8, 26), between(r, 4, 10), 0.3, 7), depth < 0.4 ? p.moss[1] : depth < 0.75 ? p.moss[2] : p.earth[0], between(r, 0.35, 0.8));
  }
  for (let i = 0; i < 60; i++) {
    const u = r() * 0.9;
    moss += path(dab(flip(u * BANK.w), 70 + 126 * u ** 1.5 + between(r, 0, 9), between(r, 10, 30), between(r, 1.5, 3.5), between(r, -0.2, 0.5) * -side), p.moss[2], between(r, 0.5, 0.9));
  }
  out += frayed(moss);
  let stones = "";
  const steps: [number, number, number][] = [[250, 170, 30], [320, 186, 26], [386, 198, 22], [444, 206, 18]];
  for (const [x, y, size] of steps) {
    stones += `<ellipse cx="${n(flip(x) + 3)}" cy="${n(y + 5)}" rx="${n(size * 1.05)}" ry="${n(size * 0.36)}" fill="${p.moss[0]}" opacity=".7"/>`;
    stones += path(blob(r, flip(x), y, size, size * 0.36, 0.12, 9), p.stone[1]);
    stones += path(blob(r, flip(x) - 3, y - 2, size * 0.78, size * 0.22, 0.16, 8), p.stone[2], 0.75);
    stones += path(blob(r, flip(x) + between(r, -10, 10), y + 3, size * 0.3, size * 0.12, 0.3, 6), p.moss[1], 0.8);
  }
  out += frayed(stones);
  return frame(BANK.w, BANK.h, side < 0 ? 43 : 47, out);
}

export const LANTERN = { w: 130, h: 190 };

/** The stone lantern. `lit` puts a flame in its window. */
export function paintLantern(p: NearPaint, lit: boolean): string {
  const r = rng(91);
  const [dark, mid, light] = p.stone;
  const cx = 65;
  const stone = (d: string, fill: string, opacity?: number) => path(d, fill, opacity);
  const slab = (y: number, half: number, tall: number, round = 3) =>
    `M${n(cx - half)} ${n(y + tall)}L${n(cx - half + round * 0.3)} ${n(y + round)}Q${n(cx - half + round * 0.4)} ${n(y)} ${n(cx - half + round * 1.6)} ${n(y)}L${n(cx + half - round * 1.6)} ${n(y)}Q${n(cx + half - round * 0.4)} ${n(y)} ${n(cx + half - round * 0.3)} ${n(y + round)}L${n(cx + half)} ${n(y + tall)}Z`;
  let out = `<ellipse cx="${cx + 8}" cy="180" rx="50" ry="8" fill="${p.moss[0]}" opacity=".7"/>`;
  out += stone(slab(164, 36, 16), mid) + stone(slab(152, 26, 13), mid);
  out += stone(`M${cx - 10} 152L${cx - 8} 108L${cx + 8} 108L${cx + 10} 152Z`, mid);
  out += stone(slab(98, 26, 11), mid);
  out += stone(`M${cx - 20} 98L${cx - 19} 62L${cx + 19} 62L${cx + 20} 98Z`, mid);
  out += stone(`M${cx - 46} 62Q${cx - 40} 54 ${cx - 22} 44Q${cx - 8} 36 ${cx} 34Q${cx + 8} 36 ${cx + 22} 44Q${cx + 40} 54 ${cx + 46} 62Q${cx + 40} 66 ${cx + 30} 64L${cx - 30} 64Q${cx - 40} 66 ${cx - 46} 62Z`, mid);
  out += stone(`M${cx - 6} 35Q${cx - 9} 26 ${cx} 16Q${cx + 9} 26 ${cx + 6} 35Z`, mid);
  const shade = (d: string) => stone(d, dark, 0.55);
  out += shade(`M${cx + 2} 152L${cx + 3} 108L${cx + 8} 108L${cx + 10} 152Z`) + shade(`M${cx + 8} 98L${cx + 9} 62L${cx + 19} 62L${cx + 20} 98Z`);
  out += shade(`M${cx + 6} 64L${cx + 30} 64Q${cx + 40} 66 ${cx + 46} 62Q${cx + 40} 54 ${cx + 22} 44Q${cx + 30} 56 ${cx + 6} 64Z`);
  out += shade(slab(164, 36, 16).replace(/^M[\d.-]+ [\d.-]+/, `M${cx + 10} 180`)) + shade(`M${cx + 6} 109L${cx + 26} 109L${cx + 26} 104L${cx + 8} 104Z`);
  const glint = (d: string) => stone(d, light, 0.7);
  out += glint(`M${cx - 44} 61Q${cx - 38} 54 ${cx - 21} 45Q${cx - 9} 38 ${cx - 2} 36Q${cx - 16} 46 ${cx - 30} 58Z`);
  out += glint(`M${cx - 19} 96L${cx - 18} 64L${cx - 13} 64L${cx - 14} 96Z`) + glint(`M${cx - 9} 150L${cx - 7} 110L${cx - 4} 110L${cx - 5} 150Z`) + glint(`M${cx - 34} 166L${cx - 20} 166L${cx - 22} 170L${cx - 35} 170Z`);
  const window = `M${cx - 10} 92L${cx - 10} 76Q${cx - 10} 68 ${cx} 68Q${cx + 10} 68 ${cx + 10} 76L${cx + 10} 92Z`;
  if (lit) {
    out += path(window, p.flame) + `<ellipse cx="${cx}" cy="84" rx="5" ry="7.5" fill="#fff6d2"/>`;
    out += stone(`M${cx - 1} 68L${cx + 1} 68L${cx + 1} 92L${cx - 1} 92Z`, dark, 0.8) + stone(`M${cx - 10} 79L${cx + 10} 79L${cx + 10} 81L${cx - 10} 81Z`, dark, 0.8);
  } else {
    out += path(window, p.night ? "#0b1416" : "#3b3f38") + stone(`M${cx - 1} 68L${cx + 1} 68L${cx + 1} 92L${cx - 1} 92Z`, mid, 0.8) + stone(`M${cx - 10} 79L${cx + 10} 79L${cx + 10} 81L${cx - 10} 81Z`, mid, 0.8);
  }
  let moss = "";
  const patches: [number, number, number][] = [[cx - 30, 56, 12], [cx - 10, 42, 9], [cx + 18, 48, 7], [cx - 26, 166, 12], [cx + 4, 162, 9], [cx - 16, 100, 8], [cx - 6, 20, 4], [cx + 22, 172, 9]];
  for (const [x, y, size] of patches) {
    moss += path(blob(r, x, y, size, size * 0.45, 0.3, 7), p.moss[1], 0.92) + path(blob(r, x - 2, y - 1.5, size * 0.6, size * 0.24, 0.3, 6), p.moss[2], 0.85);
  }
  for (let i = 0; i < 40; i++) moss += `<circle cx="${n(between(r, cx - 40, cx + 40))}" cy="${n(between(r, 40, 178))}" r="${n(between(r, 0.5, 1.4))}" fill="${pick(r, [dark, light])}" opacity=".35"/>`;
  return frame(LANTERN.w, LANTERN.h, 53, frayed(out+moss));
}

export const TUFT = { w: 120, h: 140 };
export const TUFT_KINDS = 6;

/** A tuft of meadow grass, rooted at the middle of its bottom edge. Some kinds carry seed heads or small wild flowers. */
export function paintTuft(p: NearPaint, kind: number): string {
  const r = rng(211 + kind * 17);
  const base = TUFT.h + 4;
  const blades: { tone: number; d: string; tip: Point; tall: number }[] = [];
  const count = 30 + (kind % 3) * 5;
  for (let i = 0; i < count; i++) {
    const x = 60 + between(r, -40, 40) * between(r, 0.3, 1);
    const tall = between(r, 42, 124) * (1 - Math.abs(x - 60) / 110);
    const lean = (x - 60) * between(r, 0.2, 0.75) + between(r, -16, 16);
    const tone = tall > 92 ? pick(r, [2, 3, 3, 4]) : tall > 60 ? pick(r, [1, 2, 2, 3]) : pick(r, [0, 1, 1, 2]);
    blades.push({ tone, d: blade(x, base, tall, lean, between(r, 3.6, 6.4)), tip: [x + lean, base - tall], tall });
  }
  blades.sort((a, b) => b.tall - a.tall);
  let out = path(blob(r, 60, base - 12, 44, 22, 0.2, 9), p.grass[0]);
  for (const b of blades) out += path(b.d, p.grass[b.tone]);
  let extras = "";
  if (kind % 3 === 1) {
    for (const b of blades.filter((b) => b.tall > 84).slice(0, 5)) {
      for (let i = 0; i < 5; i++) extras += path(leaf(b.tip[0] + between(r, -2, 2), b.tip[1] + i * 3.4, 6.5, 2, -1.2 + (i % 2) * 0.9 - 0.4), p.seed, 0.95);
    }
  }
  if (kind % 3 === 2) {
    const tones = [p.petals.daisy, p.petals.cosmos, p.petals.bell];
    for (let i = 0; i < 7; i++) {
      const x = between(r, 22, 98);
      const y = between(r, 52, 112);
      const size = between(r, 3, 4.6);
      const tone = pick(r, tones);
      for (let k = 0; k < 6; k++) extras += path(leaf(x, y, size, size * 0.42, (k / 6) * TAU, 0.9), tone);
      extras += `<circle cx="${n(x)}" cy="${n(y)}" r="${n(size * 0.3)}" fill="${p.petals.eye}"/>`;
    }
  }
  return frame(TUFT.w, TUFT.h, 61 + kind, frayed(out+extras));
}

export const FLOWER = { w: 70, h: 130 };
export type FlowerKind = "daisy" | "poppy" | "bell" | "cosmos";

/** A wild flower on its stem, rooted at the middle of its bottom edge: closed in bud, or `open`. */
export function paintFlower(p: NearPaint, kind: FlowerKind, open: boolean): string {
  const bend = kind === "bell" ? 12 : kind === "poppy" ? -7 : 4;
  const head: Point = [35 + bend, kind === "bell" ? 40 : 34];
  const stem: Point[] = [[35, 134], [35 + bend * 0.2, 100], [35 + bend * 0.7, 66], head];
  let out = path(limb(stem, 3.4, 1.8), p.grass[1]);
  out += path(leaf(35 + bend * 0.2, 104, 26, 5.5, -0.9, 0.5), p.grass[2]) + path(leaf(35 + bend * 0.4, 88, 22, 5, -2.3, 0.5), p.grass[1]);
  const [x, y] = head;
  const tone = p.petals[kind];
  const petals = (count: number, length: number, wide: number, turn = 0, fill = tone, belly = 0.9) => {
    let ring = "";
    for (let i = 0; i < count; i++) ring += path(leaf(x, y, length, wide, turn + (i / count) * TAU, belly), fill);
    return ring;
  };
  if (!open) {
    out += path(leaf(x, y + 6, 17, 6.5, -Math.PI / 2 + (kind === "bell" ? 2.6 : 0), 0.7), tone) + path(leaf(x, y + 8, 11, 6, -Math.PI / 2 + (kind === "bell" ? 2.6 : 0), 0.6), p.grass[2]);
  } else if (kind === "daisy") {
    out += petals(13, 17, 3.4, 0.2) + petals(13, 15, 2.2, 0.44, p.rim, 0.9) + `<circle cx="${n(x)}" cy="${n(y)}" r="5.4" fill="${p.petals.eye}"/><circle cx="${n(x - 1.4)}" cy="${n(y - 1.4)}" r="2.4" fill="#fff3b0" opacity=".7"/>`;
  } else if (kind === "cosmos") {
    out += petals(8, 18, 6.2, 0.1) + petals(8, 11, 2.6, 0.1, p.rim) + `<circle cx="${n(x)}" cy="${n(y)}" r="4" fill="${p.petals.eye}"/>`;
  } else if (kind === "poppy") {
    out += petals(4, 19, 12, 0.5, tone, 0.75) + petals(4, 13, 7, 1.3, p.rim, 0.75) + `<circle cx="${n(x)}" cy="${n(y)}" r="4.4" fill="${p.night ? "#20302c" : "#3d3a2c"}"/><circle cx="${n(x)}" cy="${n(y)}" r="2" fill="${p.petals.eye}"/>`;
  } else {
    for (const [dx, dy, turn] of [[-9, 8, 2.0], [3, 14, 1.5], [-2, -2, 1.9]] as const) {
      out += path(`M${n(x + dx - 6)} ${n(y + dy)}Q${n(x + dx - 7)} ${n(y + dy + 12)} ${n(x + dx - 9)} ${n(y + dy + 16)}L${n(x + dx - 3)} ${n(y + dy + 13)}L${n(x + dx)} ${n(y + dy + 17)}L${n(x + dx + 3)} ${n(y + dy + 13)}L${n(x + dx + 9)} ${n(y + dy + 16)}Q${n(x + dx + 7)} ${n(y + dy + 12)} ${n(x + dx + 6)} ${n(y + dy)}Q${n(x + dx)} ${n(y + dy - 7)} ${n(x + dx - 6)} ${n(y + dy)}Z`, tone);
      out += path(leaf(x + dx - 3, y + dy + 1, 10, 2, turn, 0.6), p.rim, 0.8);
    }
  }
  return frame(FLOWER.w, FLOWER.h, 67, frayed(out));
}
