export type Point = [number, number];
export type Ring = Point[];

export const TAU = Math.PI * 2;
export const clamp = (v: number, a: number, b: number): number =>
  v < a ? a : v > b ? b : v;
export const r2 = (v: number): number => Math.round(v * 100) / 100;

export const profileMax = (prof: Iterable<number>): number => {
  let m = 0;
  for (const v of prof) if (v > m) m = v;
  return m;
};

export function profileToRing(
  prof: Float64Array,
  radius: number,
  center: Point,
): Ring {
  const N = prof.length,
    [cx, cy] = center;
  const max = profileMax(prof) || 1;
  return Array.from({ length: N }, (_, k): Point => {
    const a = (k / N) * TAU,
      r = (prof[k] / max) * radius;
    return [cx + Math.cos(a) * r, cy + Math.sin(a) * r];
  });
}

export function toPath(p: readonly Point[]): string {
  const n = p.length;
  const parts = new Array<string>(n + 2);
  parts[0] = `M${r2(p[0][0])} ${r2(p[0][1])}`;
  for (let i = 0; i < n; i++) {
    const a = p[(i - 1 + n) % n],
      b = p[i],
      c = p[(i + 1) % n],
      e = p[(i + 2) % n];
    parts[i + 1] =
      `C${r2(b[0] + (c[0] - a[0]) / 6)} ${r2(b[1] + (c[1] - a[1]) / 6)} ` +
      `${r2(c[0] - (e[0] - b[0]) / 6)} ${r2(c[1] - (e[1] - b[1]) / 6)} ` +
      `${r2(c[0])} ${r2(c[1])}`;
  }
  parts[n + 1] = "Z";
  return parts.join("");
}

export const lerpRing = (
  a: readonly Point[],
  b: readonly Point[],
  t: number,
): Ring =>
  a.map(([x, y], i): Point => [x + (b[i][0] - x) * t, y + (b[i][1] - y) * t]);

export function polyPath(p: readonly Point[]): string {
  const n = p.length;
  const parts = new Array<string>(n);
  for (let i = 0; i < n; i++) {
    const q = p[i];
    parts[i] = `${r2(q[0])} ${r2(q[1])}`;
  }
  return "M" + parts.join("L") + "Z";
}

export function fitFace(
  ring: readonly Point[],
  center: Point,
  radius: number,
): { dx: number; dy: number; rx: number; ry: number } {
  const [cx, cy] = center;
  const sample: Point[] = [];
  const stride = Math.max(1, Math.round(ring.length / 110));
  for (let i = 0; i < ring.length; i += stride) sample.push(ring[i]);
  const ratios = [1 / 1.45, 1 / 1.25, 1 / 1.12, 1, 1.12, 1.25, 1.45];
  let best = { score: -1, x: cx, y: cy, a: 1, b: 1 };
  const probe = (x: number, y: number, k: number) => {
    let d2 = Infinity;
    for (const p of sample) {
      const dx = p[0] - x,
        dy = (p[1] - y) * k;
      const q = dx * dx + dy * dy;
      if (q < d2) d2 = q;
    }
    const d = Math.sqrt(d2),
      b = d / k;

    const score =
      d * b * (1 - 0.0018 * Math.abs(y - cy) - 0.004 * Math.abs(x - cx));
    if (score > best.score) best = { score, x, y, a: d, b };
  };
  const span = radius * 0.5;
  for (let y = cy - span; y <= cy + span; y += 8)
    for (let x = cx - span * 0.3; x <= cx + span * 0.3; x += 8)
      for (const k of ratios) probe(x, y, k);
  for (let y = best.y - 8; y <= best.y + 8; y += 2)
    for (let x = best.x - 8; x <= best.x + 8; x += 2)
      for (const k of ratios) probe(x, y, k);
  return {
    dx: best.x - cx,
    dy: best.y - cy,
    rx: best.a,
    ry: best.b,
  };
}

export function spanAt(
  ring: readonly Point[],
  y: number,
  center: Point,
): Point {
  let left = -Infinity,
    right = Infinity;
  const cx = center[0];
  for (let i = 0; i < ring.length; i++) {
    const p = ring[i],
      q = ring[(i + 1) % ring.length];
    if (p[1] <= y === q[1] <= y) continue;
    const x = p[0] + ((q[0] - p[0]) * (y - p[1])) / (q[1] - p[1]);
    if (x <= cx) {
      if (x > left) left = x;
    } else if (x < right) right = x;
  }
  return [
    Number.isFinite(left) ? left : cx,
    Number.isFinite(right) ? right : cx,
  ];
}
