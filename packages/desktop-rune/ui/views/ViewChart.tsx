
import { memo, useCallback, useMemo, useRef, useState, type ReactNode } from "react";
import { chartAxis, chartKind, nearestIndex, sparkShapes, sparkValues } from "@stella/views/chart";
import { estimateTextWidth, formatAxis, formatValue } from "@stella/views/format";
import { fontSize, look, mix, radius as radii, useTokens, type Tokens } from "../theme";
import type { SurfacePointer } from "../rune";
import { useT } from "@/shared/i18n";
import { useViewViewportWidth, type Paint } from "./ViewRenderer";
import { onPhone } from "../shell/phone";
import { useStill } from "./still";

const LABEL = look(fontSize.xs, 400, { lh: 1.3 });
const TITLE = look(fontSize.md, 600, { lh: 1.4 });
const TIP = look(fontSize.xs, 500, { lh: 1.35 });
const TICK_W = 60;
/** Keys are small squares, as in Stella's graphics. */
const SWATCH_RADIUS = 1.5;
type LabelAlign = "start" | "center" | "end";
const labelBox = (centre: number, width: number): { left: number; align: LabelAlign } => {
  const left = Math.max(0, Math.min(width - TICK_W, centre - TICK_W / 2));
  return { left, align: left > centre - TICK_W / 2 ? "start" : left < centre - TICK_W / 2 ? "end" : "center" };
};

type VPath = { d: string; fill?: string; stroke?: string; strokeWidth?: number; opacity?: number; cap?: "round" | "butt" };

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : Number(v) || 0);
const circle = (x: number, y: number, r: number) => `M${x - r} ${y}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0Z`;

function palette(p: Record<string, unknown>, paint: Paint, t: Tokens): string[] {
  if (Array.isArray(p.colors) && p.colors.length) return (p.colors as string[]).map((c) => paint(c) ?? c);
  const base = [t.c.chart1, t.c.chart2, t.c.chart3, t.c.chart4, t.c.chart5];
  return [...base, ...base.map((c) => mix(c, 55, t.c.background))];
}

function useScrub() {
  const [at, setAt] = useState<number | null>(null);
  const phone = onPhone();
  const gesture = useRef<{ x: number; y: number; mode: "pending" | "scrub" | "scroll" } | null>(null);
  const handle = (e: SurfacePointer, indexFor: (e: SurfacePointer) => number) => {
    if (!phone) {
      if (e.kind === "leave") return setAt(null);
      return setAt(indexFor(e));
    }
    if (e.kind === "leave") {
      gesture.current = null;
      return;
    }
    if (e.kind === "down") {
      gesture.current = { x: e.x, y: e.y, mode: "pending" };
      return;
    }
    if (e.kind === "move") {
      if (e.buttons === 0 || !gesture.current) return;
      const g = gesture.current;
      if (g.mode === "scroll") return;
      const dx = Math.abs(e.x - g.x);
      const dy = Math.abs(e.y - g.y);
      if (g.mode === "pending") {
        if (dy > 6 && dy >= dx) {
          g.mode = "scroll";
          setAt((cur) => (cur === null ? cur : null));
          return;
        }
        if (dx > 6 && dx > dy) {
          g.mode = "scrub";
        } else {
          return;
        }
      }
      setAt(indexFor(e));
      return;
    }
    if (e.kind === "up") {
      const g = gesture.current;
      gesture.current = null;
      if (!g || g.mode === "scroll" || e.cancelled) return;
      if (g.mode === "pending") {
        const next = indexFor(e);
        setAt((cur) => (cur === next ? null : next));
      }
    }
  };
  return { at, handle };
}

function Tip({ t, title, rows, x, y, width }: { t: Tokens; title: string; rows: { color: string; name: string; value: string }[]; x: [number, number]; y: number; width: number }) {
  const left = width - x[1] < 150 && x[0] > 150;
  return (
    <col
      absolute={left ? { right: Math.max(0, width - x[0] + 10), top: y } : { left: Math.min(Math.max(0, x[1] + 10), Math.max(0, width - 150)), top: y }}
      px={8}
      py={6}
      gap={3}
      radius={radii.md}
      fill={t.c.overlayTop}
      border={t.c.borderBase}
      shadows={t.shadow.overlay}
      maxW={220}
      inert
      raise
    >
      <text {...TIP} weight={600} color={t.c.foreground} nowrap>{title}</text>
      {rows.map((r) => (
        <row key={r.name} gap={6} align="center">
          <box w={8} h={8} radius={SWATCH_RADIUS} fill={r.color} />
          {rows.length > 1 ? <text {...TIP} weight={400} color={t.c.textWeak} nowrap>{r.name}</text> : null}
          <text {...TIP} color={t.c.foreground} nowrap>{r.value}</text>
        </row>
      ))}
    </col>
  );
}

const StaticVertPlot = memo(function StaticVertPlot({
  width,
  height,
  left,
  bottom,
  paths,
  yLabels,
  xLabels,
  textWeak,
  still,
}: {
  width: number;
  height: number;
  left: number;
  bottom: number;
  paths: VPath[];
  yLabels: Array<{ tick: number; top: number; text: string }>;
  xLabels: Array<{ i: number; left: number; align: LabelAlign; text: string }>;
  textWeak: string;
  /** Kept as a texture while it holds still (`useStill`). */
  still: boolean;
}) {
  return (
    <>
      <vector w={width} h={height} viewBox={[width, height]} paths={paths} cache={still} inert />
      {yLabels.map((yl) => (
        <text key={`y${yl.tick}`} {...LABEL} color={textWeak} absolute={{ left: 0, top: yl.top }} w={left - 6} textAlign="end" nowrap inert>
          {yl.text}
        </text>
      ))}
      {xLabels.map((xl) => (
        <text key={`x${xl.i}`} {...LABEL} color={textWeak} absolute={{ left: xl.left, top: height - bottom + 4 }} w={TICK_W} textAlign={xl.align} nowrap truncate inert>
          {xl.text}
        </text>
      ))}
    </>
  );
});

export function ViewChart({ p, paint }: { p: Record<string, unknown>; paint: Paint }) {
  const t = useTokens();
  const viewportWidth = useViewViewportWidth();
  const [width, setWidth] = useState(() => (viewportWidth > 0 ? Math.max(160, Math.round(viewportWidth)) : 360));
  const scrub = useScrub();
  const still = useStill(p.data);
  const { type, horizontal } = chartKind(p);
  const data = (Array.isArray(p.data) ? p.data : []) as Record<string, unknown>[];
  const xKey = String(p.x ?? "x");
  const series = useMemo(() => (Array.isArray(p.y) ? p.y : [p.y]).filter((s): s is string => typeof s === "string"), [p.y]);
  const colors = useMemo(() => palette(p, paint, t), [p.colors, paint, t]);
  const format = typeof p.format === "string" ? p.format : undefined;
  const currency = p.currency;
  const fmt = useCallback((v: number, f?: string) => formatAxis(v, f, { currency }), [currency]);
  const exact = useCallback((v: number) => (format ? formatValue(v, format, { currency }) : formatValue(v, "number")), [format, currency]);
  const xText = useCallback((v: unknown) => (typeof v === "number" ? fmt(v) : String(v ?? "")), [fmt]);
  const legend = (p.legend ?? series.length > 1) && type !== "pie";
  const title = typeof p.title === "string" ? p.title : null;
  const tipRows = (row: Record<string, unknown>) => series.map((s, i) => ({ color: colors[i % colors.length]!, name: s, value: exact(num(row[s])) }));
  const scrubFill = useMemo(() => mix(t.c.foreground, 5, "transparent"), [t]);
  const scrubRule = useMemo(() => mix(t.c.foreground, 35, "transparent"), [t]);

  const header = useMemo(
    () => (
      <>
        {title ? <text {...TITLE} color={t.c.foreground}>{title}</text> : null}
        {legend ? (
          <row gap={12} wrap>
            {series.map((s, i) => (
              <row key={s} gap={6} align="center">
                <box w={9} h={9} radius={SWATCH_RADIUS} fill={colors[i % colors.length]} />
                <text {...LABEL} color={t.c.textWeak}>{s}</text>
              </row>
            ))}
          </row>
        ) : null}
      </>
    ),
    [title, legend, series, colors, t],
  );
  const frame = (min: number, children: ReactNode) => (
    <col w="full" gap={8} onSize={(l: { w: number }) => setWidth((prev) => { const next = Math.max(min, Math.round(l.w)); return prev === next ? prev : next; })}>
      {header}
      {children}
    </col>
  );

  const height0 = typeof p.height === "number" ? p.height : 200;
  const empty = data.length === 0 || series.length === 0 || (type === "pie" && data.every((row) => !(num(row[series[0]!]) > 0)));
  const stacked = Boolean(p.stacked) && (type === "bar" || type === "area");

  const pieGeom = useMemo(() => {
    if (empty || type !== "pie") return null;
    const height = height0;
    const key = series[0] ?? "value";
    const total = data.reduce((sum, row) => sum + Math.max(0, num(row[key])), 0) || 1;
    const r = Math.min(height, width) / 2 - 4;
    const cx = r + 4;
    const cy = height / 2;
    let angle = -Math.PI / 2;
    const paths = data.map((row, i) => {
      const share = Math.max(0, num(row[key])) / total;
      const a0 = angle;
      const a1 = angle + share * Math.PI * 2;
      angle = a1;
      const large = a1 - a0 > Math.PI ? 1 : 0;
      const x0 = cx + r * Math.cos(a0);
      const y0 = cy + r * Math.sin(a0);
      const x1 = cx + r * Math.cos(a1 - 1e-6);
      const y1 = cy + r * Math.sin(a1 - 1e-6);
      return { d: share >= 0.9999 ? `M${cx - r} ${cy}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0Z` : `M${cx} ${cy}L${x0} ${y0}A${r} ${r} 0 ${large} 1 ${x1} ${y1}Z`, fill: colors[i % colors.length], stroke: t.c.background, strokeWidth: 1.5 };
    });
    return { height, key, total, cx, paths };
  }, [empty, type, height0, series, data, width, colors, t.c.background]);

  const horizGeom = useMemo(() => {
    if (empty || type === "pie" || !horizontal) return null;
    const values: number[] = [];
    for (const row of data) {
      let acc = 0;
      for (const s of series) {
        const v = num(row[s]);
        acc += v;
        values.push(v);
        if (stacked) values.push(acc);
      }
    }
    const band = Math.max(26, (stacked ? 1 : series.length) * 12 + 14);
    const axisH = 20;
    const height = typeof p.height === "number" ? p.height : data.length * band + axisH;
    const bandH = (height - axisH) / Math.max(1, data.length);
    let longest = 0;
    for (const row of data) longest = Math.max(longest, estimateTextWidth(String(row[xKey] ?? ""), fontSize.sm));
    const labelW = Math.min(Math.round(width * 0.38), Math.max(28, Math.ceil(longest) + 12));
    const plotL = labelW;
    const plotW = Math.max(40, width - plotL - 8);
    const { ticks, min: vMin, max: vMax } = chartAxis(values, { fromZero: true });
    const span = vMax - vMin || 1;
    const xOf = (v: number) => plotL + ((v - vMin) / span) * plotW;
    const paths: VPath[] = [];
    for (const tick of ticks) paths.push({ d: `M${xOf(tick)} 0V${height - axisH}`, stroke: t.c.border, strokeWidth: 1 });
    const base = new Array<number>(data.length).fill(0);
    const tipEnds = new Array<number>(data.length).fill(0);
    series.forEach((s, si) => {
      const color = colors[si % colors.length]!;
      const groupH = bandH * 0.68;
      const bh = stacked ? groupH : groupH / series.length;
      data.forEach((row, i) => {
        const v = num(row[s]);
        const y = i * bandH + (bandH - groupH) / 2 + (stacked ? 0 : bh * si);
        const x0 = xOf(stacked ? base[i]! : 0);
        const x1 = xOf(stacked ? base[i]! + v : v);
        const left = Math.min(x0, x1);
        const w = Math.max(1, Math.abs(x1 - x0));
        const r = Math.min(3, bh / 3, w / 2);
        paths.push({ d: `M${left} ${y}H${left + w - r}Q${left + w} ${y} ${left + w} ${y + r}V${y + bh - r}Q${left + w} ${y + bh} ${left + w - r} ${y + bh}H${left}Z`, fill: color });
        if (stacked) {
          base[i]! += v;
          tipEnds[i] = base[i]!;
        } else {
          tipEnds[i] = Math.max(tipEnds[i]!, v);
        }
      });
    });
    const tickLabels = ticks.map((tick) => ({ tick, ...labelBox(xOf(tick), width), text: fmt(tick, format) }));
    const tipEndX = tipEnds.map(xOf);
    return { axisH, height, bandH, labelW, paths, tickLabels, tipEndX };
  }, [empty, type, horizontal, data, series, stacked, p.height, xKey, width, colors, t.c.border, fmt, format]);

  const vertGeom = useMemo(() => {
    if (empty || type === "pie" || horizontal) return null;
    const values: number[] = [];
    for (const row of data) {
      let acc = 0;
      for (const s of series) {
        const v = num(row[s]);
        acc += v;
        values.push(v);
        if (stacked) values.push(acc);
      }
    }
    const height = height0;
    const left = 40;
    const bottom = 20;
    const plotW = Math.max(40, width - left - 4);
    const plotH = Math.max(40, height - bottom - 6);
    const numericX = type === "scatter" || data.every((row) => typeof row[xKey] === "number");
    const { ticks, min: yMin, max: yMax } = chartAxis(values, { fromZero: type === "bar" || type === "area" });
    const ySpan = yMax - yMin || 1;
    const yOf = (v: number) => 6 + plotH - ((v - yMin) / ySpan) * plotH;
    const xs = new Array<number>(data.length);
    let xMin = Infinity;
    let xMax = -Infinity;
    for (let i = 0; i < data.length; i++) {
      const v = num(data[i]![xKey]);
      xs[i] = v;
      if (v < xMin) xMin = v;
      if (v > xMax) xMax = v;
    }
    const xSpan = xMax - xMin || 1;
    const band = plotW / Math.max(1, data.length);
    const drawX = new Array<number>(data.length);
    for (let i = 0; i < data.length; i++) {
      drawX[i] = numericX && type !== "bar" ? left + ((xs[i]! - xMin) / xSpan) * plotW : left + band * i + band / 2;
    }
    const paths: VPath[] = [];
    for (const tick of ticks) paths.push({ d: `M${left} ${yOf(tick)}H${left + plotW}`, stroke: t.c.border, strokeWidth: 1 });
    const base = new Array<number>(data.length).fill(0);
    const tops: number[][] = series.map(() => new Array<number>(data.length));
    series.forEach((s, si) => {
      const color = colors[si % colors.length]!;
      if (type === "bar") {
        const groupW = band * 0.72;
        const w = stacked ? groupW : groupW / series.length;
        for (let i = 0; i < data.length; i++) {
          const v = num(data[i]![s]);
          const x = left + band * i + (band - groupW) / 2 + (stacked ? 0 : w * si);
          const y0 = yOf(stacked ? base[i]! : 0);
          const y1 = yOf(stacked ? base[i]! + v : v);
          const top = Math.min(y0, y1);
          const h = Math.max(1, Math.abs(y1 - y0));
          const r = Math.min(3, w / 3, h / 2);
          paths.push({ d: `M${x} ${top + h}V${top + r}Q${x} ${top} ${x + r} ${top}H${x + w - r}Q${x + w} ${top} ${x + w} ${top + r}V${top + h}Z`, fill: color });
          if (stacked) base[i]! += v;
        }
        return;
      }
      if (type === "scatter") {
        for (let i = 0; i < data.length; i++) {
          const y = yOf(num(data[i]![s]));
          tops[si]![i] = y;
          paths.push({ d: circle(drawX[i]!, y, 3.5), fill: color, opacity: 0.85 });
        }
        return;
      }
      if (!data.length) return;
      const lineParts = new Array<string>(data.length);
      for (let i = 0; i < data.length; i++) {
        const v = num(data[i]![s]) + (stacked ? base[i]! : 0);
        const y = yOf(v);
        tops[si]![i] = y;
        lineParts[i] = `${i ? "L" : "M"}${Math.round(drawX[i]! * 10) / 10} ${Math.round(y * 10) / 10}`;
      }
      const line = lineParts.join("");
      if (type === "area") {
        if (stacked) {
          const floorParts = new Array<string>(data.length);
          for (let i = data.length - 1; i >= 0; i--) floorParts[data.length - 1 - i] = `L${drawX[i]!} ${yOf(base[i]!)}`;
          paths.push({ d: `${line}${floorParts.join("")}Z`, fill: color, opacity: 0.85 });
          for (let i = 0; i < data.length; i++) base[i]! += num(data[i]![s]);
        } else {
          const floorY = yOf(Math.max(yMin, 0));
          paths.push({ d: `${line}L${drawX[data.length - 1]!} ${floorY}L${drawX[0]!} ${floorY}Z`, fill: color, opacity: 0.18 });
        }
      }
      paths.push({ d: line, stroke: color, strokeWidth: 2, cap: "round" });
    });
    const labelEvery = Math.max(1, Math.ceil((data.length * 44) / plotW));
    const yLabels = ticks.map((tick) => ({ tick, top: yOf(tick) - 7, text: fmt(tick, format) }));
    const xLabels: { i: number; left: number; align: LabelAlign; text: string }[] = [];
    for (let i = 0; i < data.length; i += labelEvery) {
      xLabels.push({ i, ...labelBox(drawX[i]!, width), text: xText(data[i]![xKey]) });
    }
    return { height, left, bottom, plotH, band, drawX, tops, paths, yLabels, xLabels };
  }, [empty, type, horizontal, data, series, stacked, height0, width, xKey, colors, t.c.border, fmt, format, xText]);

  if (empty) {
    return frame(
      120,
      <col w="full" h={height0}>
        <vector w={width} h={height0} viewBox={[width, height0]} paths={[{ d: `M0 ${height0 - 1}H${width}`, stroke: t.c.border, strokeWidth: 1 }]} />
      </col>,
    );
  }

  if (pieGeom) {
    const { height, key, total, cx, paths } = pieGeom;
    return frame(
      120,
      <row gap={16} align="center">
        <vector w={cx * 2} h={height} viewBox={[cx * 2, height]} paths={paths} cache={still} />
        <col gap={6} grow={1}>
          {data.map((row, i) => (
            <row key={i} gap={8} align="center">
              <box w={9} h={9} radius={SWATCH_RADIUS} fill={colors[i % colors.length]} />
              <text {...LABEL} size={fontSize.sm} color={t.c.foreground} grow={1}>{String(row[xKey] ?? "")}</text>
              <text {...LABEL} size={fontSize.sm} color={t.c.textWeak}>{`${Math.round((Math.max(0, num(row[key])) / total) * 100)}%`}</text>
            </row>
          ))}
        </col>
      </row>,
    );
  }

  if (horizGeom) {
    const { axisH, height, bandH, labelW, paths, tickLabels, tipEndX } = horizGeom;
    const at = scrub.at;
    const onPointer = (e: SurfacePointer) => scrub.handle(e, (ev) => Math.max(0, Math.min(data.length - 1, Math.floor(ev.y / bandH))));
    return frame(
      160,
      <col w="full" h={height}>
        {at !== null ? <box absolute={{ left: 0, top: at * bandH }} w={width} h={bandH} fill={scrubFill} inert /> : null}
        <vector w={width} h={height} viewBox={[width, height]} paths={paths} cache={still} inert />
        {data.map((row, i) => (
          <text key={`l${i}`} {...LABEL} size={fontSize.sm} color={t.c.foreground} absolute={{ left: 0, top: i * bandH + bandH / 2 - 9 }} w={labelW - 8} nowrap truncate inert>
            {String(row[xKey] ?? "")}
          </text>
        ))}
        {tickLabels.map((tk) => (
          <text key={`v${tk.tick}`} {...LABEL} color={t.c.textWeak} absolute={{ left: tk.left, top: height - axisH + 4 }} w={TICK_W} textAlign={tk.align} nowrap inert>
            {tk.text}
          </text>
        ))}
        <surface absolute={{ left: 0, top: 0, right: 0, bottom: axisH }} touch="pan-y" onPointer={onPointer} />
        {at !== null && data[at] ? <Tip t={t} title={xText(data[at]![xKey])} rows={tipRows(data[at]!)} x={[tipEndX[at]!, tipEndX[at]!]} y={Math.max(0, at * bandH + bandH / 2 - (14 + series.length * 17) / 2)} width={width} /> : null}
      </col>,
    );
  }

  const { height, left, bottom, plotH, band, drawX, tops, paths, yLabels, xLabels } = vertGeom!;
  const at = scrub.at;
  const scrubPaths: VPath[] | null =
    at !== null && type !== "bar" && at < drawX.length
      ? (() => {
          const x = drawX[at]!;
          const out: VPath[] = [{ d: `M${x} 6V${6 + plotH}`, stroke: scrubRule, strokeWidth: 1 }];
          for (let si = 0; si < series.length; si++) {
            const y = tops[si]![at];
            if (y === undefined) continue;
            out.push({ d: circle(x, y, 5), fill: t.c.background });
            out.push({ d: circle(x, y, 3.5), fill: colors[si % colors.length] });
          }
          return out;
        })()
      : null;

  const onPointer = (e: SurfacePointer) => {
    scrub.handle(e, (ev) => (type === "bar" ? Math.max(0, Math.min(data.length - 1, Math.floor((ev.x - left) / band))) : nearestIndex(drawX, ev.x)));
  };

  return frame(
    160,
    <col w="full" h={height}>
      {at !== null && type === "bar" ? <box absolute={{ left: left + band * at, top: 6 }} w={band} h={plotH} fill={scrubFill} inert /> : null}
      <StaticVertPlot width={width} height={height} left={left} bottom={bottom} paths={paths} yLabels={yLabels} xLabels={xLabels} textWeak={t.c.textWeak} still={still} />
      {scrubPaths ? <vector absolute={{ left: 0, top: 0 }} w={width} h={height} viewBox={[width, height]} paths={scrubPaths} inert /> : null}
      <surface absolute={{ left: 0, top: 0, right: 0, bottom: bottom }} touch="pan-y" onPointer={onPointer} />
      {at !== null && data[at] ? <Tip t={t} title={xText(data[at]![xKey])} rows={tipRows(data[at]!)} x={type === "bar" ? [left + band * at, left + band * (at + 1)] : [drawX[at]!, drawX[at]!]} y={4} width={width} /> : null}
    </col>,
  );
}

export function ViewSparkline({ p, paint }: { p: Record<string, unknown>; paint: Paint }) {
  const t = useTokens();
  const tr = useT();
  const fixed = typeof p.width === "number" ? p.width : null;
  const [measured, setMeasured] = useState(80);
  const w = fixed ?? (p.width === undefined ? 80 : measured);
  const h = typeof p.height === "number" ? p.height : 24;
  const color = paint(p.color) ?? t.c.interactive;
  const { values, paths } = useMemo(() => {
    const vals = sparkValues(p);
    const shapes = sparkShapes(vals, w, h, p);
    const out: VPath[] = [];
    if (p.type === "bar") for (const b of shapes.bars) out.push({ d: `M${b.x} ${b.y}h${b.w}v${b.h}h${-b.w}Z`, fill: color, opacity: b.negative ? 0.45 : 1 });
    else {
      if (p.type === "area") out.push({ d: shapes.area, fill: color, opacity: 0.16 });
      out.push({ d: shapes.line, stroke: color, strokeWidth: 1.5, cap: "round" });
      if (shapes.last) out.push({ d: circle(shapes.last.x, shapes.last.y, 2), fill: color });
    }
    return { values: vals, paths: out };
  }, [p, w, h, color]);
  const box = fixed !== null || p.width === undefined ? { w } : { w: (p.width === "full" || typeof p.width === "string" ? p.width : "full") as "full", onSize: (r: { w: number }) => setMeasured(Math.max(8, r.w)) };
  return (
    <col {...box} h={h} label={values.length ? tr("shell.display.viewKit.trendFromTo", { from: String(values[0]), to: String(values[values.length - 1]) }) : tr("shell.display.viewKit.trend")}>
      <vector w={w} h={h} viewBox={[w, h]} paths={paths} />
    </col>
  );
}
