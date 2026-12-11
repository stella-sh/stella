// The value axis every platform's `<Chart>` draws (desktop and web ui/views/ViewChart.tsx, mobile
// src/views/ViewChart.tsx), so a chart reads the same everywhere.

/** Steps an axis may use, per power of ten. */
const STEPS = [1, 2, 2.5, 5];
/** Most intervals an axis draws; the tightest nice step within this wins. */
const MAX_INTERVALS = 5;

const clean = (v: number) => Number.parseFloat(v.toPrecision(12));

/**
 * Nice ticks from the first at or below `min` to the last at or above `max`: the smallest round
 * step (1, 2, 2.5 or 5 × 10ⁿ) that covers the data in at most five intervals, so the axis ends at
 * the first round value past the data rather than a whole step or two beyond it.
 */
export function niceTicks(min: number, max: number): number[] {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return [0, 1];
  let lo = Math.min(min, max);
  let hi = Math.max(min, max);
  if (lo === hi) {
    if (lo === 0) return [0, 1];
    lo = Math.min(lo, 0);
    hi = Math.max(hi, 0);
  }
  const span = hi - lo;
  const exp = Math.floor(Math.log10(span / MAX_INTERVALS));
  for (let e = exp; e <= exp + 2; e++) {
    for (const m of STEPS) {
      const step = m * 10 ** e;
      const first = Math.floor(clean(lo / step));
      const last = Math.ceil(clean(hi / step));
      if (last - first > MAX_INTERVALS) continue;
      const ticks: number[] = [];
      for (let i = first; i <= last; i++) ticks.push(clean(i * step));
      return ticks;
    }
  }
  return [lo, hi];
}

/**
 * The range a chart's value axis spans for `values` (each series' values, stacked totals
 * included): from zero unless the data sits well away from it (a line or scatter of 95…105 keeps
 * its detail), to the data's extremes, then out to nice ticks.
 */
export function chartAxis(values: readonly number[], options: { fromZero: boolean }): { ticks: number[]; min: number; max: number } {
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = 0; i < values.length; i++) {
    const v = values[i]!;
    if (!Number.isFinite(v)) continue;
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  if (lo === Infinity) return { ticks: [0, 1], min: 0, max: 1 };
  if (options.fromZero || (lo > 0 && lo < hi * 0.5)) lo = Math.min(lo, 0);
  if (options.fromZero || (hi < 0 && hi > lo * 0.5)) hi = Math.max(hi, 0);
  const ticks = niceTicks(lo, hi);
  return { ticks, min: ticks[0]!, max: ticks[ticks.length - 1]! };
}

/** A chart's kind and whether its bars run sideways: `horizontal`, `orientation: "horizontal"` or a type like "barh" / "horizontal-bar" / "column". */
export function chartKind(p: Record<string, unknown>): { type: "line" | "area" | "bar" | "pie" | "scatter"; horizontal: boolean } {
  const raw = String(p.type ?? "line").toLowerCase().replace(/[\s_]+/gu, "-");
  const sideways = p.horizontal === true || p.orientation === "horizontal" || p.layout === "horizontal" || raw === "barh" || raw === "hbar" || raw === "horizontal-bar" || raw === "bar-horizontal";
  const type = sideways || raw === "column" || raw === "bars" || raw === "histogram" ? "bar" : raw === "donut" || raw === "doughnut" ? "pie" : raw === "dot" || raw === "points" ? "scatter" : raw === "line" || raw === "area" || raw === "bar" || raw === "pie" || raw === "scatter" ? raw : "line";
  return { type, horizontal: sideways && type === "bar" };
}

/** The index whose x is nearest `x` (xs in drawing order). */
export function nearestIndex(xs: readonly number[], x: number): number {
  let best = 0;
  let gap = Infinity;
  for (let i = 0; i < xs.length; i++) {
    const d = Math.abs(xs[i]! - x);
    if (d < gap) {
      gap = d;
      best = i;
    }
  }
  return best;
}

/** A `<Sparkline>`'s numbers: `data` as numbers, or rows read at `y` (or their one numeric field). */
export function sparkValues(p: Record<string, unknown>): number[] {
  const data = Array.isArray(p.data) ? p.data : Array.isArray(p.values) ? p.values : [];
  const key = typeof p.y === "string" ? p.y : null;
  const out: number[] = [];
  for (let i = 0; i < data.length; i++) {
    const d = data[i];
    let n: number;
    if (typeof d === "number") n = d;
    else if (d && typeof d === "object") {
      const row = d as Record<string, unknown>;
      let v: unknown;
      if (key) v = row[key];
      else {
        for (const k in row) {
          if (typeof row[k] === "number") {
            v = row[k];
            break;
          }
        }
      }
      n = typeof v === "number" ? v : Number(v);
    } else n = Number(d);
    if (Number.isFinite(n)) out.push(n);
  }
  return out;
}

/** A sparkline's shapes in a `w`×`h` box: the line, the area under it, bars, and the last point. */
export function sparkShapes(values: readonly number[], w: number, h: number, p: Record<string, unknown>): { line: string; area: string; bars: { x: number; y: number; w: number; h: number; negative: boolean }[]; last: { x: number; y: number } | null; zeroY: number } {
  const pad = 2;
  const len = values.length;
  let lo0 = typeof p.min === "number" ? p.min : Infinity;
  let hi0 = typeof p.max === "number" ? p.max : -Infinity;
  if (lo0 === Infinity || hi0 === -Infinity) {
    let minV = Infinity;
    let maxV = -Infinity;
    for (let i = 0; i < len; i++) {
      const v = values[i]!;
      if (v < minV) minV = v;
      if (v > maxV) maxV = v;
    }
    if (lo0 === Infinity) lo0 = minV;
    if (hi0 === -Infinity) hi0 = maxV;
  }
  const bar = p.type === "bar";
  const lo = bar ? Math.min(0, lo0) : lo0;
  const hi = bar ? Math.max(0, hi0) : hi0;
  const span = hi - lo || 1;
  const plotH = h - pad * 2;
  const yOf = (v: number) => pad + plotH * (1 - (v - lo) / span);
  const zeroY = yOf(Math.max(lo, Math.min(hi, 0)));
  if (len === 0) return { line: "", area: "", bars: [], last: null, zeroY };
  if (bar) {
    const band = w / len;
    const bw = Math.max(1, band * 0.7);
    const halfGap = (band - bw) / 2;
    const bars = new Array<{ x: number; y: number; w: number; h: number; negative: boolean }>(len);
    for (let i = 0; i < len; i++) {
      const v = values[i]!;
      const y = yOf(v);
      bars[i] = { x: i * band + halfGap, y: Math.min(y, zeroY), w: bw, h: Math.max(1, Math.abs(zeroY - y)), negative: v < 0 };
    }
    return { line: "", area: "", bars, last: null, zeroY };
  }
  const step = len === 1 ? 0 : (w - pad * 2) / (len - 1);
  const x0 = len === 1 ? w / 2 : pad;
  let line = "";
  let firstX = 0;
  let lx = 0;
  let ly = 0;
  for (let i = 0; i < len; i++) {
    const x = len === 1 ? x0 : pad + step * i;
    const y = yOf(values[i]!);
    if (i === 0) firstX = x;
    lx = x;
    ly = y;
    line += `${i ? "L" : "M"}${Math.round(x * 10) / 10} ${Math.round(y * 10) / 10}`;
  }
  const floor = h - pad;
  const area = `${line}L${Math.round(lx * 10) / 10} ${floor}L${Math.round(firstX * 10) / 10} ${floor}Z`;
  return { line, area, bars: [], last: { x: lx, y: ly }, zeroY };
}
