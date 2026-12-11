import { EYE_POSES } from "@stella/character/eyes";
import { C as STAR_C, SHAPES } from "@stella/character/shapes";

const FONT_DIR = "/landing/redesign-fonts/";

const FACES = {
  dela: [["RK Dela Gothic", "DelaGothicOne", "400"]],
  comic: [
    ["RK Comic", "ComicNeueBold", "700"],
    ["RK Comic Italic", "ComicNeueBoldItalic", "700"],
  ],
  press: [["RK Press Start", "PressStart2P", "400"]],
  bangers: [["RK Bangers", "Bangers", "400"]],
  kid: [["RK Schoolbell", "Schoolbell", "400"]],
  barlow: [
    ["RK Barlow", "BarlowSC500", "500"],
    ["RK Barlow", "BarlowSC600", "600"],
    ["RK Barlow", "BarlowSC700", "700"],
    ["RK Barlow Italic", "BarlowSCItalic", "500"],
  ],
  jersey: [["Look Jersey", "Jersey10", "400"]],
  sketch: [
    ["Look Playpen", "PlaypenSans", "400"],
    ["Look Caveat", "Caveat", "400"],
  ],
  ops: [
    ["Look Ops Display", "OpsDisplay", "700"],
    ["Look Ops Kanji", "OpsKanji", "700"],
    ["Look Ops Text", "OpsText", "400"],
  ],
  island: [["Look Island", "IslandRound", "400"]],
  kiwi: [["Look Kiwi", "KiwiMaru", "400"]],
} as const;

export type FontSet = keyof typeof FACES | "serif" | "manrope";

function loadPageVarFont(cssVar: string, italic = false) {
  const root = document.querySelector<HTMLElement>("[data-landing-root]") ?? document.body;
  const family = getComputedStyle(root).getPropertyValue(cssVar).trim();
  if (!family) return Promise.resolve();
  const loads = [document.fonts.load(`400 20px ${family}`)];
  if (italic) loads.push(document.fonts.load(`italic 400 20px ${family}`));
  return Promise.all(loads).catch(() => undefined);
}

const requested = new Map<FontSet, Promise<unknown>>();

export function loadFonts(sets: readonly FontSet[]): Promise<unknown> {
  if (typeof document === "undefined") return Promise.resolve();
  return Promise.all(
    sets.map((set) => {
      const hit = requested.get(set);
      if (hit) return hit;
      if (set === "serif") {
        const serif = loadPageVarFont("--l-serif", true);
        requested.set(set, serif);
        return serif;
      }
      if (set === "manrope") {
        const manrope = loadPageVarFont("--font-sans");
        requested.set(set, manrope);
        return manrope;
      }
      const loads = FACES[set].map(([family, file, weight]) => {
        const face = new FontFace(family, `url(${FONT_DIR}${file}.woff2) format("woff2")`, { weight, display: "block" });
        document.fonts.add(face);
        return face.load().catch(() => undefined);
      });
      const all = Promise.all(loads);
      requested.set(set, all);
      return all;
    }),
  );
}

export const F = {
  dela: '"RK Dela Gothic", "Hiragino Sans", sans-serif',
  comic: '"RK Comic", "Comic Sans MS", sans-serif',
  comicI: '"RK Comic Italic", "RK Comic", sans-serif',
  press: '"RK Press Start", monospace',
  bangers: '"RK Bangers", Impact, sans-serif',
  kid: '"RK Schoolbell", "Comic Sans MS", cursive',
  barlow: '"RK Barlow", "Arial Narrow", sans-serif',
  barlowI: '"RK Barlow Italic", "RK Barlow", sans-serif',
  manrope: 'var(--font-sans), "Manrope", system-ui, sans-serif',
  pixel: "var(--l-pixel), monospace",
  doto: "var(--l-doto), monospace",
  mona: "var(--l-sans), system-ui, sans-serif",
  mono: "var(--l-mono), ui-monospace, monospace",
  jersey: '"Look Jersey", var(--l-pixel), monospace',
  playpen: '"Look Playpen", "Comic Sans MS", cursive',
  caveat: '"Look Caveat", "Comic Sans MS", cursive',
  opsDisplay: '"Look Ops Display", "Arial Narrow", sans-serif',
  opsKanji: '"Look Ops Kanji", "Hiragino Sans", sans-serif',
  opsText: '"Look Ops Text", var(--font-sans), sans-serif',
  island: '"Look Island", "Nunito", system-ui, sans-serif',
  kiwi: '"Look Kiwi", Georgia, serif',
};

export function hash(n: number, seed = 0): number {
  let x = Math.imul((n | 0) ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(seed + 0x27d4eb2f, 0xc2b2ae35);
  x ^= x >>> 15;
  x = Math.imul(x, 0x2c1b3c6d);
  x ^= x >>> 12;
  x = Math.imul(x, 0x297a2d39);
  x ^= x >>> 15;
  return (x >>> 0) / 4294967296;
}

export const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));
export const lerp = (a: number, b: number, k: number) => a + (b - a) * k;

export const STAR = {
  C: STAR_C,
  path: SHAPES.star.path,
  ring: SHAPES.star.ring,
  face: SHAPES.star.face,
};

export function eyePath(cx: number, cy: number, ew: number, eh: number, pose: keyof typeof EYE_POSES = "neutral") {
  const pts = EYE_POSES[pose];
  return "M" + pts.map(([x, y]) => `${(cx + x * ew).toFixed(2)} ${(cy + y * eh).toFixed(2)}`).join("L") + "Z";
}

export function starEyes() {
  const f = STAR.face;
  const sx = STAR.C + f.dx;
  const sy = STAR.C + f.dy - f.ry * 0.05;
  const half = f.rx * 0.42;
  return { l: [sx - half, sy] as [number, number], r: [sx + half, sy] as [number, number], ew: f.rx * 0.78, eh: f.ry * 0.62 };
}

export function ovalLines(text: string, n: number): string[] {
  const words = text.split(/\s+/);
  if (n <= 1 || words.length < n) return [text];
  const len = (a: number, b: number) => words.slice(a, b).join(" ").length;
  const total = text.length;
  const prof = Array.from({ length: n }, (_, i) => {
    const y = (i + 0.5) / n - 0.5;
    return Math.sqrt(Math.max(0.05, 1 - (2 * y) ** 2 * 0.75));
  });
  const ps = prof.reduce((s, v) => s + v, 0);
  const target = prof.map((p) => (p / ps) * total);
  let best: number[] = [];
  let bestCost = Infinity;
  const rec = (start: number, line: number, cuts: number[]) => {
    if (line === n - 1) {
      const all = [...cuts, words.length];
      let cost = 0;
      for (let i = 0; i < all.length; i++) {
        const a = i === 0 ? 0 : all[i - 1];
        cost += (len(a, all[i]) - target[i]) ** 2;
      }
      if (cost < bestCost) {
        bestCost = cost;
        best = all;
      }
      return;
    }
    for (let c = start + 1; c <= words.length - (n - 1 - line); c++) rec(c, line + 1, [...cuts, c]);
  };
  rec(0, 0, []);
  const out: string[] = [];
  let a = 0;
  for (const b of best) {
    out.push(words.slice(a, b).join(" "));
    a = b;
  }
  return out;
}
