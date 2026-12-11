import { PX, trace, type Art } from "./iso";

type Legend = Record<string, string>;

const DAY: Legend = { c: "#fff7e6", C: "#e9d6b4", K: "#2b2535", r: "#f29a9a", R: "#e0566a", l: "#6fcf4a", L: "#3f9f38", k: "#8a6a48", b: "#4e5b77", B: "#343f58", y: "#f2b33c", q: "#f29a4a", Q: "#d9722e", w: "#ffffff" };
const NIGHT: Legend = { c: "#b9bdd6", C: "#8d92b3", K: "#16131f", r: "#b9809c", R: "#c2607c", l: "#3f9f8a", L: "#2c7a72", k: "#4f4560", b: "#39405e", B: "#262b45", y: "#c9a25a", q: "#c08a6a", Q: "#9a6650", w: "#dfe3f5" };

function art(rows: string[], legend: Legend, flip = false): Art {
  const tall = rows.length;
  const wide = Math.max(...rows.map((row) => row.length));
  const buffer = new Int32Array(wide * tall);
  rows.forEach((row, y) => {
    for (let x = 0; x < row.length; x++) {
      const ink = legend[row[x]!];
      if (ink) buffer[y * wide + (flip ? wide - 1 - x : x)] = parseInt(ink.slice(1), 16) + 1;
    }
  });
  return { w: wide * PX, h: tall * PX, paths: trace(buffer, wide, tall) };
}

const SPROUT = [
  ["..l....l..", "..Ll..lL..", "...l..l...", ".cccccccc.", "cccccccccc", "ccKccccKcc", "ccKccccKcc", "crccccccrc", "CCccccccCC", ".CCCCCCCC.", ".k......k."],
  [".l......l.", ".Ll....lL.", ".cccccccc.", "cccccccccc", "ccKccccKcc", "crccccccrc", "CCccccccCC", ".CCCCCCCC.", "kk......kk"],
  ["...l..l...", "...L..L...", "...l..l...", ".cccccccc.", "cccccccccc", "ccKccccKcc", "ccKccccKcc", "crccccccrc", "CCccccccCC", ".CCCCCCCC.", "..k....k.."],
];
const BIRD = [
  ["...B....", "..BBb...", ".bbbbKy.", "bbbccb..", "..bb...."],
  ["........", "..bbb...", ".bbbbKy.", "bbBBcb..", "..BB...."],
];
const FISH = ["q.qqq.", "qqQQKq", "q.qqq."];
const HEART = [".RR.RR.", "RrrRrrR", "RrrrrrR", ".RrrrR.", "..RrR..", "...R..."];

export type Cast = { sprout: Art[]; bird: Art[][]; fish: Art; heart: Art };

export function makeCast(dark: boolean): Cast {
  const legend = dark ? NIGHT : DAY;
  return {
    sprout: SPROUT.map((rows) => art(rows, legend)),
    bird: [BIRD.map((rows) => art(rows, legend)), BIRD.map((rows) => art(rows, legend, true))],
    fish: art(FISH, legend),
    heart: art(HEART, DAY),
  };
}
