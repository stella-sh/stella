/**
 * The hand that draws Sketchbook. Every line in the look is a `Stroke`: an ideal centre line
 * walked at pen speed, pushed off course by smooth noise (a slow wander that belongs to the shape
 * and a faster one that belongs to the frame, which is what makes a redrawn line "boil"), with a
 * pen pressure that swells and thins along the way. A stroke is inked in runs of that weight, so the line
 * has a nib's weight rather than a plotter's.
 */

export type Pt = readonly [number, number];
/** A drawn line: its centre points and the half width of the nib at each. */
export type Stroke = { x: number[]; y: number[]; h: number[] };

export function rng(seed: number): () => number {
  let a = (seed | 0) + 0x6d2b79f5;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const lattice = (seed: number, i: number) => {
  let h = Math.imul(i ^ Math.imul(seed, 0x9e3779b1), 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 2147483648 - 1;
};

/** Smooth noise in -1..1 along one axis. */
export function noise(seed: number, x: number): number {
  const i = Math.floor(x);
  const f = x - i;
  const u = f * f * (3 - 2 * f);
  return lattice(seed, i) * (1 - u) + lattice(seed, i + 1) * u;
}

/** Points along a polyline at even steps of `step` (the last point kept). */
export function walk(points: readonly Pt[], step: number): Pt[] {
  const out: Pt[] = [points[0]!];
  let carry = 0;
  for (let i = 1; i < points.length; i++) {
    const [ax, ay] = points[i - 1]!;
    const [bx, by] = points[i]!;
    const len = Math.hypot(bx - ax, by - ay);
    if (len === 0) continue;
    let at = step - carry;
    while (at <= len) {
      out.push([ax + ((bx - ax) * at) / len, ay + ((by - ay) * at) / len]);
      at += step;
    }
    carry = len - (at - step);
  }
  const last = points[points.length - 1]!;
  const tail = out[out.length - 1]!;
  if (Math.hypot(last[0] - tail[0], last[1] - tail[1]) > step * 0.35) out.push(last);
  else out[out.length - 1] = last;
  return out;
}

export type Hand = {
  /** The shape's own seed: its wander stays the same from frame to frame. */
  seed: number;
  /** The frame's seed: what differs between two drawings of the same line. */
  frame?: number;
  /** Nib width in points. */
  weight?: number;
  /** How far the line strays, in points. */
  wander?: number;
  /** How far one frame differs from the next, in points. */
  boil?: number;
  /** Where along its length the noise starts, so a line that grows keeps the part already drawn. */
  from?: number;
  /** Leaves the ends blunt (a loop that closes on itself). */
  blunt?: boolean;
};

const STEP = 5;

/** Draws a polyline by hand. */
export function draw(points: readonly Pt[], hand: Hand): Stroke {
  const { seed, frame = 0, weight = 1.5, wander = 1.1, boil = 0.5, from = 0, blunt = false } = hand;
  const p = walk(points, STEP);
  const n = p.length;
  const x = new Array<number>(n);
  const y = new Array<number>(n);
  const h = new Array<number>(n);
  const half = weight / 2;
  const length = (n - 1) * STEP;
  for (let i = 0; i < n; i++) {
    const a = p[Math.max(0, i - 1)]!;
    const b = p[Math.min(n - 1, i + 1)]!;
    let nx = -(b[1] - a[1]);
    let ny = b[0] - a[0];
    const nl = Math.hypot(nx, ny) || 1;
    nx /= nl;
    ny /= nl;
    const s = from + i * STEP;
    const off = wander * noise(seed, s / 84) + wander * 0.35 * noise(seed + 11, s / 23) + boil * noise(seed * 7 + frame * 131 + 5, s / 37);
    x[i] = p[i]![0] + nx * off;
    y[i] = p[i]![1] + ny * off;
    const along = i * STEP;
    const lands = blunt ? 1 : 0.62 + 0.38 * Math.min(1, along / 7);
    const lifts = blunt ? 1 : 0.34 + 0.66 * Math.min(1, (length - along) / 12);
    h[i] = half * (0.86 + 0.24 * noise(seed + 3, s / 61) + 0.1 * noise(seed * 3 + frame * 17 + 9, s / 29)) * lands * lifts;
  }
  return { x, y, h };
}

const f1 = (v: number) => Math.round(v * 10) / 10;

export type Inked = { d: string; stroke?: string; strokeWidth?: number; fill?: string; opacity?: number };

/** Points a nib travels before its weight is read again. */
const RUN = 14;

/**
 * A stroke as the engine draws it: runs of line, each at the nib's weight there, so the line
 * swells and thins along its length. `upto` (0..1) stops short, for a pen-stroke reveal.
 */
export function nib(stroke: Stroke, color: string, upto = 1, into: Inked[] = []): Inked[] {
  const total = stroke.x.length;
  if (total < 2 || upto <= 0) return into;
  const n = upto >= 1 ? total : Math.max(2, Math.ceil(total * upto));
  for (let from = 0; from < n - 1; from += RUN) {
    const to = Math.min(n - 1, from + RUN);
    let d = "";
    let weight = 0;
    for (let i = from; i <= to; i++) {
      d += `${i === from ? "M" : "L"}${f1(stroke.x[i]!)} ${f1(stroke.y[i]!)}`;
      weight += stroke.h[i]!;
    }
    into.push({ d, stroke: color, strokeWidth: f1((weight / (to - from + 1)) * 2) });
  }
  return into;
}

/** The centre line of a stroke as one open path at a single weight (pencil shading). */
export function thread(stroke: Stroke): string {
  let d = "";
  for (let i = 0; i < stroke.x.length; i++) d += `${i === 0 ? "M" : "L"}${f1(stroke.x[i]!)} ${f1(stroke.y[i]!)}`;
  return d;
}

/** A closed outline of points as a filled path. */
export function area(points: readonly Pt[]): string {
  let d = "";
  for (let i = 0; i < points.length; i++) d += `${i === 0 ? "M" : "L"}${f1(points[i]![0])} ${f1(points[i]![1])}`;
  return `${d}Z`;
}

const arc = (cx: number, cy: number, r: number, a0: number, a1: number, out: Pt[]) => {
  const steps = Math.max(2, Math.ceil((Math.abs(a1 - a0) * r) / 4));
  for (let i = 1; i <= steps; i++) {
    const a = a0 + ((a1 - a0) * i) / steps;
    out.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r]);
  }
};

/**
 * A rounded rectangle walked clockwise in one go, as a hand draws a pill: it starts on the top
 * edge at `start` (0..1 along it) and, with `lap`, carries on past where it began.
 */
export function loop(x: number, y: number, w: number, h: number, r: number, start = 0.3, lap = 0): Pt[] {
  r = Math.max(0, Math.min(r, w / 2, h / 2));
  const sx = x + r + (w - 2 * r) * start;
  const out: Pt[] = [[sx, y]];
  const Q = Math.PI / 2;
  out.push([x + w - r, y]);
  if (r > 0) arc(x + w - r, y + r, r, -Q, 0, out);
  out.push([x + w, y + h - r]);
  if (r > 0) arc(x + w - r, y + h - r, r, 0, Q, out);
  out.push([x + r, y + h]);
  if (r > 0) arc(x + r, y + h - r, r, Q, 2 * Q, out);
  out.push([x, y + r]);
  if (r > 0) arc(x + r, y + r, r, 2 * Q, 3 * Q, out);
  out.push([sx, y]);
  if (lap > 0) {
    const room = x + w - r - sx;
    if (room >= lap) out.push([sx + lap, y]);
    else {
      out.push([x + w - r, y]);
      if (r > 0) arc(x + w - r, y + r, r, -Q, -Q + Math.min(Q, (lap - room) / r), out);
    }
  }
  return out;
}

/** An ellipse walked for `turns` of a circle from angle `a0`, its radius drifting by `drift` so the ends miss each other. */
export function ring(cx: number, cy: number, rx: number, ry: number, turns = 1.07, a0 = -2.2, drift = 0.05): Pt[] {
  const steps = Math.max(12, Math.ceil((turns * 2 * Math.PI * Math.max(rx, ry)) / 3.5));
  const out: Pt[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const a = a0 + t * turns * 2 * Math.PI;
    const k = 1 - drift / 2 + drift * t;
    out.push([cx + Math.cos(a) * rx * k, cy + Math.sin(a) * ry * k]);
  }
  return out;
}

/**
 * Samples a path of absolute `M L Q C Z` commands into polylines, one per pen-down. `O cx cy rx ry`
 * is an ellipse drawn in one go, a little past where it began.
 */
export function trace(d: string): Pt[][] {
  const out: Pt[][] = [];
  const tokens = d.match(/[MLQCZO]|-?\d*\.?\d+/g) ?? [];
  let i = 0;
  let cur: Pt[] = [];
  let px = 0;
  let py = 0;
  let cmd = "";
  const num = () => Number(tokens[i++]);
  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (/[MLQCZO]/.test(tok)) {
      cmd = tok;
      i++;
      if (cmd === "Z") {
        if (cur.length) cur.push(cur[0]!);
        continue;
      }
    }
    if (cmd === "O") {
      if (cur.length > 1) out.push(cur);
      cur = [];
      const cx = num();
      const cy = num();
      const rx = num();
      const ry = num();
      out.push(ring(cx, cy, rx, ry, 1.08, -2.4 + ((cx + cy) % 5) * 0.4, 0.08));
      cmd = "";
      continue;
    }
    if (cmd === "M") {
      if (cur.length > 1) out.push(cur);
      px = num();
      py = num();
      cur = [[px, py]];
      cmd = "L";
    } else if (cmd === "L") {
      px = num();
      py = num();
      cur.push([px, py]);
    } else if (cmd === "Q") {
      const cx = num();
      const cy = num();
      const ex = num();
      const ey = num();
      const steps = Math.max(4, Math.ceil((Math.hypot(cx - px, cy - py) + Math.hypot(ex - cx, ey - cy)) / 5));
      for (let k = 1; k <= steps; k++) {
        const t = k / steps;
        const m = 1 - t;
        cur.push([m * m * px + 2 * m * t * cx + t * t * ex, m * m * py + 2 * m * t * cy + t * t * ey]);
      }
      px = ex;
      py = ey;
    } else if (cmd === "C") {
      const ax = num();
      const ay = num();
      const bx = num();
      const by = num();
      const ex = num();
      const ey = num();
      const steps = Math.max(5, Math.ceil((Math.hypot(ax - px, ay - py) + Math.hypot(bx - ax, by - ay) + Math.hypot(ex - bx, ey - by)) / 5));
      for (let k = 1; k <= steps; k++) {
        const t = k / steps;
        const m = 1 - t;
        cur.push([
          m * m * m * px + 3 * m * m * t * ax + 3 * m * t * t * bx + t * t * t * ex,
          m * m * m * py + 3 * m * m * t * ay + 3 * m * t * t * by + t * t * t * ey,
        ]);
      }
      px = ex;
      py = ey;
    } else {
      i++;
    }
  }
  if (cur.length > 1) out.push(cur);
  return out;
}

/** A straight line that starts `before` early and runs `after` long, as ruled lines cross at a corner. */
export function line(a: Pt, b: Pt, before = 0, after = 0): Pt[] {
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
  const ux = (b[0] - a[0]) / len;
  const uy = (b[1] - a[1]) / len;
  return [
    [a[0] - ux * before, a[1] - uy * before],
    [b[0] + ux * after, b[1] + uy * after],
  ];
}

/** Parallel pencil strokes across a band: from `(x, y)` over `length`, each stroke leaning by `(dx, dy)`. */
export function hatch(seed: number, x: number, y: number, length: number, along: "x" | "y", dx: number, dy: number, gap = 4.2): string {
  const rand = rng(seed);
  let d = "";
  for (let at = rand() * gap; at < length; at += gap * (0.75 + rand() * 0.5)) {
    const sx = along === "x" ? x + at : x;
    const sy = along === "x" ? y : y + at;
    const k = 0.72 + rand() * 0.36;
    d += `M${f1(sx + rand() - 0.5)} ${f1(sy + rand() - 0.5)}L${f1(sx + dx * k)} ${f1(sy + dy * k)}`;
  }
  return d;
}

/** A marker swipe: a band with wavering edges and chisel ends, its second pass a little narrower. */
export function swipe(seed: number, x: number, y: number, w: number, h: number, frame = 0): string {
  const top: Pt[] = [];
  const bottom: Pt[] = [];
  const steps = Math.max(3, Math.ceil(w / 14));
  const lean = h * 0.22;
  const tilt = noise(seed + 5, 0.5) * Math.min(2.2, h * 0.12);
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const px = x + w * t;
    const slope = tilt * (t - 0.5) * 2;
    top.push([px + lean * 0.5 + noise(seed + frame, i * 0.9) * 1.2, y + slope + noise(seed + 1 + frame * 3, i * 0.6) * 1.1]);
    bottom.push([px - lean * 0.5 + noise(seed + 2 + frame, i * 0.9) * 1.2, y + h + slope + noise(seed + 3 + frame * 3, i * 0.6) * 1.1]);
  }
  return area([...top, ...bottom.reverse()]);
}

/** A back-and-forth scribble that fills a rounded box, as a hand shades a shape in with one stroke. */
export function scribble(seed: number, x: number, y: number, w: number, h: number, r: number, gap = 5): Pt[] {
  const rand = rng(seed);
  r = Math.min(r, w / 2, h / 2);
  const inset = (px: number) => {
    const d = Math.min(px - x, x + w - px);
    if (d >= r) return 0;
    const k = r - d;
    return r - Math.sqrt(Math.max(0, r * r - k * k));
  };
  const out: Pt[] = [];
  const lean = Math.min(h * 0.5, 9);
  let up = false;
  for (let px = x + 2; px < x + w - 2 + lean; px += gap * (0.8 + rand() * 0.4)) {
    const bx = Math.min(x + w - 1.5, Math.max(x + 1.5, up ? px : px - lean));
    const cut = inset(bx) + 1.5 + rand() * 1.2;
    out.push([bx, up ? y + cut : y + h - cut]);
    up = !up;
  }
  return out;
}
