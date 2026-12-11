import { cast, rgb, type Lch } from "./color";

/** One art pixel in points: the whole look, world and interface, is drawn on this grid. */
export const PX = 2;
/** Half a block's width and a block's height, in art pixels. */
export const HALF = 8;
export const RISE = 8;

export const enum Mat {
  none,
  grass,
  dirt,
  stone,
  sand,
  water,
  trunk,
  leaf,
  pine,
  blossom,
  plank,
  wall,
  roof,
  brick,
  window,
  door,
  lamp,
  cloud,
  ore,
  path,
  snow,
  count,
}

export const TOP = 1;
export const LEFT = 2;
export const RIGHT = 3;

const RIM = 0;
const LIGHT = 1;
const SHADE = 2;
const MID = 3;
const DARK = 4;
const DEEP = 5;
const TONES = 6;

const BASE: Record<number, Lch> = {
  [Mat.grass]: [0.74, 0.17, 136],
  [Mat.dirt]: [0.56, 0.075, 58],
  [Mat.stone]: [0.66, 0.018, 262],
  [Mat.sand]: [0.86, 0.075, 88],
  [Mat.water]: [0.76, 0.1, 222],
  [Mat.trunk]: [0.46, 0.065, 48],
  [Mat.leaf]: [0.66, 0.16, 146],
  [Mat.pine]: [0.56, 0.11, 168],
  [Mat.blossom]: [0.82, 0.1, 352],
  [Mat.plank]: [0.72, 0.085, 72],
  [Mat.wall]: [0.9, 0.035, 86],
  [Mat.roof]: [0.6, 0.17, 30],
  [Mat.brick]: [0.7, 0.02, 250],
  [Mat.window]: [0.78, 0.07, 228],
  [Mat.door]: [0.5, 0.11, 32],
  [Mat.lamp]: [0.9, 0.13, 90],
  [Mat.cloud]: [0.97, 0.008, 240],
  [Mat.ore]: [0.8, 0.12, 190],
  [Mat.path]: [0.78, 0.05, 80],
  [Mat.snow]: [0.96, 0.012, 240],
};

const turn = (h: number, target: number, amount: number) => (h + ((((target - h + 540) % 360) - 180) * amount) + 360) % 360;

/** The six tones of a material by day: edge light, lit top, top in shadow, the side facing us, the side turned away, and the darkest line. */
function dayTones([l, c, h]: Lch, soft = 1): Lch[] {
  return [
    [Math.min(0.99, l + 0.07 * soft), c * 0.9, turn(h, 100, 0.12)],
    [l, c, h],
    [l - 0.085 * soft, c * 0.95, turn(h, 265, 0.1)],
    [l - 0.1 * soft, c, turn(h, 265, 0.08)],
    [l - 0.2 * soft, c * 1.02, turn(h, 270, 0.18)],
    [l - 0.29 * soft, c * 0.95, turn(h, 275, 0.26)],
  ];
}

const SOFT: Record<number, number> = { [Mat.cloud]: 0.42, [Mat.snow]: 0.6, [Mat.wall]: 0.8 };

const MOON: Lch = [0, 0.05, 262];
const LAMP: Lch = [0, 0.028, 70];
const moonlit = ([l, c, h]: Lch): Lch => cast([0.12 + l * 0.5, c, h], 0.58, MOON);
const lamplit = ([l, c, h]: Lch): Lch => cast([0.17 + l * 0.52, c, h], 0.5, LAMP);

export type Palette = { cold: Int32Array; warm: Int32Array; glow: number; pane: number; sky: number };

export const hexOf = (packed: number) => `#${(packed - 1).toString(16).padStart(6, "0")}`;

const pack = (lch: Lch) => rgb(lch) + 1;

export function makePalette(dark: boolean, sky: number): Palette {
  const cold = new Int32Array(Mat.count * TONES);
  const warm = new Int32Array(Mat.count * TONES);
  for (let m = 1; m < Mat.count; m++) {
    const tones = dayTones(BASE[m]!, SOFT[m]);
    for (let t = 0; t < TONES; t++) {
      const emits = dark && m === Mat.lamp;
      cold[m * TONES + t] = pack(dark && !emits ? moonlit(tones[t]!) : tones[t]!);
      warm[m * TONES + t] = pack(dark && !emits ? lamplit(tones[t]!) : tones[t]!);
    }
  }
  return { cold, warm, glow: pack([0.93, 0.13, 92]), pane: pack(dark ? [0.36, 0.05, 262] : [0.8, 0.075, 225]), sky };
}

/** A block of voxels: `n` along the axis running down-right on screen, `m` down-left, `z` up. */
export type Model = { n: number; m: number; z: number; v: Uint8Array; lights: number[]; flipped: Set<number> };

export const makeModel = (n: number, m: number, z: number): Model => ({ n, m, z, v: new Uint8Array(n * m * z), lights: [], flipped: new Set() });
export const cell = (g: Model, i: number, j: number, k: number) => (k * g.m + j) * g.n + i;
export const get = (g: Model, i: number, j: number, k: number) => (i < 0 || j < 0 || k < 0 || i >= g.n || j >= g.m || k >= g.z ? 0 : g.v[(k * g.m + j) * g.n + i]!);
export const put = (g: Model, i: number, j: number, k: number, mat: number) => {
  if (i >= 0 && j >= 0 && k >= 0 && i < g.n && j < g.m && k < g.z) g.v[(k * g.m + j) * g.n + i] = mat;
};
export const fill = (g: Model, i0: number, j0: number, k0: number, i1: number, j1: number, k1: number, mat: number) => {
  for (let k = k0; k <= k1; k++) for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) put(g, i, j, k, mat);
};
export const where = (g: Model, index: number): [number, number, number] => [index % g.n, Math.floor(index / g.n) % g.m, Math.floor(index / (g.n * g.m))];

export const hash = (i: number, j: number, k = 0) => {
  let h = (Math.imul(i, 73856093) ^ Math.imul(j, 19349663) ^ Math.imul(k, 83492791)) >>> 0;
  h = Math.imul(h ^ (h >>> 15), 2246822519) >>> 0;
  return (h ^ (h >>> 13)) >>> 0;
};

export const sizeOf = (g: Model) => ({ wide: (g.n + g.m) * HALF, tall: (g.n + g.m - 2) * (HALF / 2) + (g.z - 1) * RISE + HALF * 2 });
/** Where a voxel's bounding square starts, in art pixels from the model's own corner. */
export const spot = (g: Model, i: number, j: number, k: number): [number, number] => [(i - j + g.m - 1) * HALF, (i + j) * (HALF / 2) + (g.z - 1 - k) * RISE];

export type Canvas = { wide: number; tall: number; color: Int32Array; ids: Int32Array };
export const makeCanvas = (wide: number, tall: number): Canvas => ({ wide, tall, color: new Int32Array(wide * tall), ids: new Int32Array(wide * tall) });

/** The material and tone of one art pixel of a side face (`u` across, `v` down, both 0..7). */
function side(mat: number, u: number, v: number, h: number, face: number): number {
  const tone = face === LEFT ? MID : DARK;
  const line = face === LEFT ? DARK : DEEP;
  switch (mat) {
    case Mat.grass:
      return v < 2 || (v === 2 && ((u + (h & 3)) & 3) < 2) ? Mat.grass * TONES + tone : Mat.dirt * TONES + tone;
    case Mat.snow:
      return v < 2 ? Mat.snow * TONES + tone : Mat.stone * TONES + tone;
    case Mat.plank:
      return mat * TONES + (v === 3 || v === 7 ? line : tone);
    case Mat.roof:
      return mat * TONES + (v === 3 || v === 7 ? line : tone);
    case Mat.brick: {
      const joint = v === 3 || v === 7 || (v < 3 ? u === 3 : u === 7);
      return mat * TONES + (joint ? line : tone);
    }
    case Mat.window: {
      if (u >= 1 && u <= 6 && v >= 1 && v <= 6) return u === 1 || u === 6 || v === 1 || v === 6 ? Mat.trunk * TONES + line : u === 2 && v === 2 ? -2 : -1;
      return Mat.wall * TONES + tone;
    }
    case Mat.door: {
      if (u >= 1 && u <= 6) return u === 5 && v === 4 ? Mat.lamp * TONES + LIGHT : Mat.door * TONES + (u === 1 || u === 6 || v === 0 ? line : tone);
      return Mat.wall * TONES + tone;
    }
    case Mat.stone:
      return (h & 31) === 3 && u >= 2 && u <= 3 && v >= 3 && v <= 4 ? Mat.ore * TONES + LIGHT : mat * TONES + tone;
    case Mat.water:
      return mat * TONES + ((u + (h & 1)) % 4 === 1 ? LIGHT : tone - 1);
    default:
      return mat * TONES + tone;
  }
}

/** A top face's own marks, where a material has any (`x` 0..15, `r` 0..7 inside the diamond). */
function crown(mat: number, x: number, r: number, h: number): number {
  switch (mat) {
    case Mat.grass:
      return (h & 7) === 1 && r === 3 && (x === 6 || x === 7) ? RIM : -1;
    case Mat.water:
      return ((h & 3) === 0 && r === 3 && x >= 5 && x <= 8) || ((h & 7) === 5 && r === 5 && x >= 8 && x <= 9) ? RIM : -1;
    case Mat.roof:
      return (x + r * 2) % 8 < 2 ? SHADE : -1;
    case Mat.plank:
    case Mat.door:
      return (x + r * 2) % 8 < 1 ? SHADE : -1;
    case Mat.path:
      return (h & 3) === 2 && r === 4 && x >= 7 && x <= 8 ? SHADE : -1;
    case Mat.leaf:
    case Mat.pine:
    case Mat.blossom:
      return (h & 3) === 1 && r === 2 && x >= 7 && x <= 8 ? RIM : (h & 3) === 2 && r === 5 && x >= 6 && x <= 7 ? SHADE : -1;
    default:
      return -1;
  }
}

const FLOWERS = [pack([0.9, 0.14, 95]), pack([0.72, 0.19, 20]), pack([0.96, 0.02, 90]), pack([0.74, 0.14, 300])];

export type PaintOptions = { ox?: number; oy?: number; tint?: number; night?: boolean; flowers?: boolean };

const mixTo = (color: number, to: number, t: number) => {
  const a = color - 1;
  const b = to - 1;
  const ch = (s: number) => Math.round(((a >> s) & 255) * (1 - t) + ((b >> s) & 255) * t);
  return ((ch(16) << 16) | (ch(8) << 8) | ch(0)) + 1;
};

/**
 * Paints a model back to front in a 2:1 isometric view: each visible face one flat tone (top
 * lightest, the side toward +j mid, the side toward +i dark), a light edge where a top meets open
 * air, a dark line where a taller block stands on it, and shadows cast down-right.
 */
export function paintModel(g: Model, pal: Palette, out: Canvas, options: PaintOptions = {}) {
  const { ox = 0, oy = 0, tint = 0, night = false, flowers = true } = options;
  const solid = (i: number, j: number, k: number) => {
    const m = get(g, i, j, k);
    return m !== 0 && m !== Mat.lamp;
  };
  const lit = (index: number) => night !== g.flipped.has(index);
  const lights = g.lights.filter(lit).map((index) => where(g, index));
  const near = (i: number, j: number, k: number) => {
    if (!night) return false;
    for (const [a, b, c] of lights) {
      const d = (a - i) * (a - i) + (b - j) * (b - j) + (c - k) * (c - k) * 0.6;
      if (d <= (get(g, a, b, c) === Mat.lamp ? 6.5 : 2.5)) return true;
    }
    return false;
  };
  const dot = (x: number, y: number, color: number, id: number) => {
    if (x < 0 || y < 0 || x >= out.wide || y >= out.tall) return;
    const at = y * out.wide + x;
    out.color[at] = tint ? mixTo(color, pal.sky, tint) : color;
    out.ids[at] = id;
  };
  for (let k = 0; k < g.z; k++) {
    for (let j = 0; j < g.m; j++) {
      for (let i = 0; i < g.n; i++) {
        const mat = get(g, i, j, k);
        if (!mat) continue;
        const [sx, sy] = spot(g, i, j, k);
        const x0 = ox + sx;
        const y0 = oy + sy;
        const index = cell(g, i, j, k);
        const id = index * 4;
        const glows = (mat === Mat.lamp || mat === Mat.window) && lit(index);
        if (mat === Mat.lamp) {
          const post = pal.cold[Mat.trunk * TONES + DARK]!;
          for (let y = 2; y < 13; y++) for (let x = 7; x < 9; x++) dot(x0 + x, y0 + y, post, id + TOP);
          for (let y = -4; y < 2; y++) {
            for (let x = 5; x < 11; x++) {
              const frame = y === -4 || y === 1 || x === 5 || x === 10;
              dot(x0 + x, y0 + y, frame ? pal.cold[Mat.trunk * TONES + DEEP]! : glows ? pal.glow : pal.cold[Mat.cloud * TONES + (x < 8 ? LIGHT : MID)]!, id + TOP);
            }
          }
          continue;
        }
        const h = hash(i, j, k);
        const tones = near(i, j, k) ? pal.warm : pal.cold;
        const openLeft = !solid(i, j + 1, k);
        const openRight = !solid(i + 1, j, k);
        if (openLeft) {
          let shadow = false;
          for (let n = 1; n <= 5 && !shadow; n++) shadow = solid(i - n, j + 1, k + n);
          const contact = solid(i, j + 1, k - 1);
          for (let u = 0; u < 8; u++) {
            const ys = y0 + 5 + (u >> 1);
            for (let v = 0; v < 8; v++) {
              let code = side(mat, u, v, h, LEFT);
              let color: number;
              if (code < 0) color = glows ? pal.glow : code === -2 && !night ? tones[Mat.cloud * TONES + LIGHT]! : pal.pane;
              else {
                if (shadow && code % TONES === MID) code += 1;
                if (contact && v === 7 && code % TONES < DEEP) code += 1;
                color = tones[code]!;
              }
              dot(x0 + u, ys + v, color, id + LEFT);
            }
          }
        }
        if (openRight) {
          const contact = solid(i + 1, j, k - 1);
          for (let u = 0; u < 8; u++) {
            const ys = y0 + 5 + ((7 - u) >> 1);
            for (let v = 0; v < 8; v++) {
              let code = side(mat, u, v, h, RIGHT);
              let color: number;
              if (code < 0) color = glows ? pal.glow : night ? pal.pane : mixTo(pal.pane, tones[Mat.window * TONES + DARK]!, 0.45);
              else {
                if (contact && v === 7 && code % TONES < DEEP) code += 1;
                color = tones[code]!;
              }
              dot(x0 + 8 + u, ys + v, color, id + RIGHT);
            }
          }
        }
        if (!solid(i, j, k + 1)) {
          let shadow = false;
          for (let n = 1; n <= 6 && !shadow; n++) shadow = solid(i - n, j, k + n);
          const wallLeft = solid(i - 1, j, k + 1);
          const wallRight = solid(i, j - 1, k + 1);
          const flat = shadow ? SHADE : LIGHT;
          for (let r = 0; r < 8; r++) {
            const hw = r < 4 ? 2 * (r + 1) : 2 * (8 - r);
            for (let x = 8 - hw; x < 8 + hw; x++) {
              let tone = flat;
              const mark = crown(mat, x, r, h);
              if (mark >= 0 && !(shadow && mark === RIM)) tone = mark;
              if (r >= 4) {
                if (openLeft && x < 8 - hw + 2) tone = shadow ? LIGHT : RIM;
                else if (openRight && x >= 8 + hw - 2) tone = shadow ? LIGHT : RIM;
              } else if ((wallLeft && x < 8 - hw + 2) || (wallRight && x >= 8 + hw - 2)) tone = MID;
              dot(x0 + x, y0 + r, tones[mat * TONES + tone]!, id + TOP);
            }
          }
          if (flowers && mat === Mat.grass && !shadow && h % 9 === 0 && !solid(i, j + 1, k + 1) && !solid(i + 1, j, k + 1) && get(g, i, j, k + 1) === 0) {
            const bloom = FLOWERS[(h >>> 8) % FLOWERS.length]!;
            const fx = x0 + 5 + ((h >>> 4) & 3) * 2;
            const fy = y0 + 1 + ((h >>> 6) & 1);
            const petal = night ? mixTo(bloom, tones[Mat.grass * TONES + MID]!, 0.45) : bloom;
            for (let a = 0; a < 4; a++) dot(fx + (a & 1), fy + (a >> 1), petal, id + TOP);
            dot(fx, fy + 2, tones[Mat.leaf * TONES + DARK]!, id + TOP);
            dot(fx, fy + 3, tones[Mat.leaf * TONES + DARK]!, id + TOP);
          }
        }
      }
    }
  }
}

export type Path = { d: string; fill: string };

/** A canvas as one path of merged rectangles per colour, in points. */
export function trace(buffer: Int32Array, wide: number, tall: number, scale = PX): Path[] {
  const parts = new Map<number, string[]>();
  const emit = (c: number, x: number, y: number, w: number, h: number) => {
    let list = parts.get(c);
    if (!list) parts.set(c, (list = []));
    list.push(`M${x * scale} ${y * scale}h${w * scale}v${h * scale}h${-w * scale}z`);
  };
  let open = new Map<number, [color: number, since: number]>();
  for (let y = 0; y <= tall; y++) {
    const next = new Map<number, [number, number]>();
    if (y < tall) {
      const row = y * wide;
      let x = 0;
      while (x < wide) {
        const c = buffer[row + x]!;
        if (c === 0) {
          x++;
          continue;
        }
        let end = x + 1;
        while (end < wide && buffer[row + end] === c) end++;
        const key = x * 4096 + end;
        const held = open.get(key);
        if (held && held[0] === c) {
          next.set(key, held);
          open.delete(key);
        } else next.set(key, [c, y]);
        x = end;
      }
    }
    for (const [key, [c, since]] of open) {
      const x = Math.floor(key / 4096);
      emit(c, x, since, (key % 4096) - x, y - since);
    }
    open = next;
  }
  const out: Path[] = [];
  for (const [c, list] of parts) out.push({ d: list.join(""), fill: `#${(c - 1).toString(16).padStart(6, "0")}` });
  return out;
}

export type Art = { w: number; h: number; paths: Path[] };
export const artOf = (canvas: Canvas): Art => ({ w: canvas.wide * PX, h: canvas.tall * PX, paths: trace(canvas.color, canvas.wide, canvas.tall) });

/** The painted part of a canvas alone, as art. */
export function cropped(canvas: Canvas): Art {
  let x0 = canvas.wide;
  let y0 = canvas.tall;
  let x1 = 0;
  let y1 = 0;
  for (let y = 0; y < canvas.tall; y++) {
    for (let x = 0; x < canvas.wide; x++) {
      if (!canvas.color[y * canvas.wide + x]) continue;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  }
  const wide = Math.max(1, x1 - x0 + 1);
  const tall = Math.max(1, y1 - y0 + 1);
  const buffer = new Int32Array(wide * tall);
  for (let y = 0; y < tall; y++) for (let x = 0; x < wide; x++) buffer[y * wide + x] = canvas.color[(y + y0) * canvas.wide + x + x0]!;
  return { w: wide * PX, h: tall * PX, paths: trace(buffer, wide, tall) };
}

/** One block on its own, as the item a broken block leaves behind. */
export function blockArt(mat: number, pal: Palette): Art {
  const g = makeModel(1, 1, 1);
  put(g, 0, 0, 0, mat === Mat.window || mat === Mat.door ? Mat.plank : mat);
  const { wide, tall } = sizeOf(g);
  const canvas = makeCanvas(wide, tall);
  paintModel(g, pal, canvas, { flowers: false });
  return artOf(canvas);
}

/** The colours a block breaks into. */
export const crumbs = (mat: number, pal: Palette): string[] => {
  const of = mat === Mat.window || mat === Mat.door ? Mat.plank : mat;
  return [LIGHT, MID, DARK, RIM].map((t) => hexOf(pal.cold[of * TONES + t]!));
};

/** The outline of one block and three stages of it cracking, as art the size of a block. */
export function blockMarks(): { outline: Art; cracks: Art[] } {
  const g = makeModel(1, 1, 1);
  put(g, 0, 0, 0, Mat.stone);
  const { wide, tall } = sizeOf(g);
  const solidAt = makeCanvas(wide, tall);
  paintModel(g, makePalette(false, 1), solidAt, { flowers: false });
  const inside = (x: number, y: number) => x >= 0 && y >= 0 && x < wide && y < tall && solidAt.color[y * wide + x] !== 0;
  const outline = new Int32Array(wide * tall);
  const cracks = [0, 1, 2].map(() => new Int32Array(wide * tall));
  for (let y = 0; y < tall; y++) {
    for (let x = 0; x < wide; x++) {
      if (!inside(x, y)) continue;
      if (!inside(x - 1, y) || !inside(x + 1, y) || !inside(x, y - 1) || !inside(x, y + 1)) outline[y * wide + x] = 0xffffff + 1;
      const h = hash(x >> 1, y >> 1, 5) % 9;
      for (let stage = 0; stage < 3; stage++) if (h <= stage) cracks[stage]![y * wide + x] = 0x14121c + 1;
    }
  }
  const art = (buffer: Int32Array): Art => ({ w: wide * PX, h: tall * PX, paths: trace(buffer, wide, tall) });
  return { outline: art(outline), cracks: cracks.map(art) };
}
