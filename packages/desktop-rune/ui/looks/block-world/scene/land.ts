import { cell, fill, get, hash, makeModel, Mat, put, type Model } from "./iso";

export type Place = [i: number, j: number, k: number];

/** The main island and where its living parts are. */
export type Land = {
  model: Model;
  ground: number;
  chimney: Place;
  flag: Place;
  /** The top of the falling water and how many blocks it drops. */
  fall: { at: Place[]; drop: number };
  pond: Place[];
};

const SIZE = 24;
const TALL = 34;
const GROUND = 17;

function tree(g: Model, i: number, j: number, k: number, kind: number, tall = 3) {
  fill(g, i, j, k, i, j, k + tall - 1, Mat.trunk);
  const top = k + tall;
  if (kind === Mat.pine) {
    for (const [dk, wide] of [[-1, 1], [0, 1], [1, 0.5], [2, 0.5], [3, 0]] as const) {
      for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) if (Math.abs(a) + Math.abs(b) <= wide * 2) put(g, i + a, j + b, top + dk, kind);
    }
    put(g, i, j, top - 1, Mat.trunk);
    return;
  }
  fill(g, i - 1, j - 1, top - 1, i + 1, j + 1, top, kind);
  put(g, i, j, top - 1, Mat.trunk);
  for (const [a, b] of [[-2, 0], [2, 0], [0, -2], [0, 2]] as const) put(g, i + a, j + b, top - 1 + (hash(i + a, j + b) & 1), kind);
  for (const [a, b] of [[0, 0], [-1, 0], [1, 0], [0, -1], [0, 1]] as const) put(g, i + a, j + b, top + 1, kind);
  put(g, i, j, top + 2, kind);
}

export function makeIsland(): Land {
  const g = makeModel(SIZE, SIZE, TALL);
  const G = GROUND;
  const mid = (SIZE - 1) / 2;
  const riseOf = (i: number, j: number) => {
    const hill = Math.hypot(i - 5.4, j - 7.4);
    if (hill < 2.8) return 2;
    if (hill < 4.8) return 1;
    return Math.hypot(i - 20, j - 17.5) < 4.4 ? -1 : 0;
  };
  for (let j = 0; j < SIZE; j++) {
    for (let i = 0; i < SIZE; i++) {
      const dx = i - mid;
      const dy = j - mid;
      const a = Math.atan2(dy, dx);
      const reach = 10.4 * (1 + 0.08 * Math.sin(3 * a + 0.6) + 0.05 * Math.sin(5 * a + 2.1));
      const d = Math.hypot(dx, dy) / reach;
      if (d > 1) continue;
      const top = G + riseOf(i, j);
      const spike = hash(i, j, 3) % 23 === 0 ? 3 : 0;
      const depth = 2 + Math.floor((1 - d) ** 0.72 * 13 + (hash(i, j, 7) % 100) / 55) + spike;
      for (let k = Math.max(0, G - depth); k <= top; k++) put(g, i, j, k, k === top ? Mat.grass : k >= top - 2 ? Mat.dirt : Mat.stone);
    }
  }

  const pond: Place[] = [];
  const px = 11.6;
  const py = 17.4;
  for (let j = 0; j < SIZE; j++) {
    for (let i = 0; i < SIZE; i++) {
      if (get(g, i, j, G) !== Mat.grass) continue;
      const d = Math.hypot((i - px) * 0.82, j - py);
      if (d < 2.5) {
        put(g, i, j, G, Mat.none);
        put(g, i, j, G - 1, Mat.water);
        pond.push([i, j, G - 1]);
      } else if (d < 3.25) put(g, i, j, G, Mat.sand);
    }
  }
  const fallAt: Place[] = [];
  for (const i of [10, 11]) {
    let j = Math.round(py);
    while (get(g, i, j + 1, G - 1) !== Mat.none) {
      j++;
      put(g, i, j, G, Mat.none);
      put(g, i, j, G - 1, Mat.water);
      pond.push([i, j, G - 1]);
    }
    fill(g, i, j + 1, G - (i === 10 ? 11 : 9), i, j + 1, G - 1, Mat.water);
    fallAt.push([i, j + 1, G - 1]);
  }

  const hi = 13;
  const hj = 5;
  fill(g, hi, hj, G + 1, hi + 4, hj + 3, G + 3, Mat.wall);
  for (const [a, b] of [[0, 0], [4, 0], [0, 3], [4, 3]] as const) fill(g, hi + a, hj + b, G + 1, hi + a, hj + b, G + 3, Mat.trunk);
  fill(g, hi, hj, G + 1, hi + 4, hj + 3, G + 1, Mat.brick);
  put(g, hi + 2, hj + 3, G + 1, Mat.door);
  put(g, hi + 2, hj + 3, G + 2, Mat.door);
  for (const [a, b] of [[1, 3], [3, 3], [4, 1], [4, 2]] as const) {
    put(g, hi + a, hj + b, G + 2, Mat.window);
    g.lights.push(cell(g, hi + a, hj + b, G + 2));
  }
  fill(g, hi - 1, hj - 1, G + 4, hi + 5, hj + 4, G + 4, Mat.roof);
  fill(g, hi - 1, hj, G + 5, hi + 5, hj + 3, G + 5, Mat.roof);
  fill(g, hi - 1, hj + 1, G + 6, hi + 5, hj + 2, G + 6, Mat.roof);
  fill(g, hi + 1, hj + 1, G + 6, hi + 1, hj + 1, G + 8, Mat.brick);
  for (let j = hj + 4; j <= hj + 8; j++) if (get(g, hi + 2, j, G) === Mat.grass) put(g, hi + 2, j, G, Mat.path);
  for (let i = hi; i <= hi + 1; i++) if (get(g, i, hj + 8, G) === Mat.grass) put(g, i, hj + 8, G, Mat.path);

  const ti = 4;
  const tj = 6;
  const tk = G + 3;
  fill(g, ti, tj, tk, ti + 2, tj + 2, tk + 5, Mat.brick);
  put(g, ti + 1, tj + 2, tk + 3, Mat.window);
  put(g, ti + 2, tj + 1, tk + 2, Mat.window);
  g.lights.push(cell(g, ti + 1, tj + 2, tk + 3), cell(g, ti + 2, tj + 1, tk + 2));
  put(g, ti + 1, tj + 2, tk, Mat.door);
  for (const [a, b] of [[0, 0], [2, 0], [0, 2], [2, 2]] as const) put(g, ti + a, tj + b, tk + 6, Mat.brick);

  tree(g, 20, 7, G + 1, Mat.leaf, 3);
  tree(g, 5, 16, G + 1, Mat.blossom, 3);
  tree(g, 2, 11, G + 2, Mat.pine, 2);
  tree(g, 9, 3, G + 2, Mat.pine, 3);
  tree(g, 11, 2, G + 1, Mat.pine, 2);
  put(g, 20, 14, G, Mat.leaf);
  put(g, 8, 12, G + 1, Mat.leaf);

  for (const [i, j] of [[12, 11], [17, 15]] as const) {
    const base = get(g, i, j, G) ? G : G - 1;
    put(g, i, j, base + 1, Mat.lamp);
    g.lights.push(cell(g, i, j, base + 1));
  }

  return { model: g, ground: G, chimney: [hi + 1, hj + 1, G + 8], flag: [ti, tj, tk + 6], fall: { at: fallAt, drop: 9 }, pond };
}

/** A small island far off: a mound of earth with a tree or two. */
export function makeIslet(seed: number, reach: number, bare = false): Model {
  const n = Math.ceil(reach * 2) + 3;
  const g = makeModel(n, n, 14);
  const G = 6;
  const mid = (n - 1) / 2;
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const a = Math.atan2(j - mid, i - mid);
      const d = Math.hypot(i - mid, j - mid) / (reach * (1 + 0.14 * Math.sin(3 * a + seed)));
      if (d > 1) continue;
      const depth = 1 + Math.floor((1 - d) ** 0.8 * (reach + 1.5) + (hash(i, j, seed) % 100) / 80);
      for (let k = Math.max(0, G - depth); k <= G; k++) put(g, i, j, k, k === G ? Mat.grass : k >= G - 1 ? Mat.dirt : Mat.stone);
    }
  }
  const c = Math.round(mid);
  if (bare) return g;
  if (seed % 3 !== 2) tree(g, c - (seed & 1), c, G + 1, seed % 2 ? Mat.pine : Mat.leaf, 2);
  else put(g, c, c, G + 1, Mat.stone);
  return g;
}

/** A cloud as a low slab with a rise on it. */
export function makeCloud(seed: number): Model {
  const long = 5 + (seed % 4);
  const g = makeModel(long, 4, 2);
  for (let i = 0; i < long; i++) {
    for (let j = 0; j < 4; j++) {
      const edge = (i === 0 || i === long - 1) && (j === 0 || j === 3);
      if (!edge) put(g, i, j, 0, Mat.cloud);
    }
  }
  const from = 1 + (seed % 2);
  fill(g, from, 1, 1, Math.min(long - 2, from + 2), 2, 1, Mat.cloud);
  return g;
}
