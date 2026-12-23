import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { CANVAS_OP, isCompactCanvasCommands } from "@stella/views/canvas";
import { isContainedSource } from "@stella/views/call-policy";
import type { ViewCanvasListener } from "@stella/views/session";
import type { HostElement } from "../../host/reconciler";
import { font, mix, useTokens } from "../theme";
import { ownDrag } from "./own-drag";
import type { Paint } from "./ViewRenderer";
import { useStill } from "./still";

type Style = { fill?: string; stroke?: string; width?: number; opacity?: number; cap?: "butt" | "round" | "square"; radius?: number };
type Path = { d: string; fill?: string; stroke?: string; strokeWidth?: number; opacity?: number; cap?: "round" | "butt" };
type Overlay = { kind: "text"; text: string; x: number; y: number; style: Record<string, unknown>; alpha: number } | { kind: "image"; src: string; x: number; y: number; w: number; h: number; alpha: number };

const r1 = (v: number) => Math.round(v * 10) / 10;

const ELLIPSE_SEGMENTS = 40;
const COS40 = new Float64Array(ELLIPSE_SEGMENTS);
const SIN40 = new Float64Array(ELLIPSE_SEGMENTS);
for (let i = 0; i < ELLIPSE_SEGMENTS; i++) {
  const t = (i / ELLIPSE_SEGMENTS) * Math.PI * 2;
  COS40[i] = Math.cos(t);
  SIN40[i] = Math.sin(t);
}

const PATH_TOKEN_RE = /[a-zA-Z]|-?\d*\.?\d+(?:e[-+]?\d+)?/gu;
const pathTokenCache = new Map<string, string[]>();

function tokenizePath(d: string): string[] {
  let tokens = pathTokenCache.get(d);
  if (!tokens) {
    tokens = d.match(PATH_TOKEN_RE) ?? [];
    if (pathTokenCache.size >= 256) pathTokenCache.delete(pathTokenCache.keys().next().value!);
    pathTokenCache.set(d, tokens);
  }
  return tokens;
}

function ellipsePath(m0: number, m1: number, m2: number, m3: number, m4: number, m5: number, ident: boolean, cx: number, cy: number, rx: number, ry: number): string {
  if (ident) {
    const ar = Math.abs(rx);
    const br = Math.abs(ry);
    const a = r1(ar);
    const b = r1(br);
    const a2 = r1(2 * ar);
    return `M${r1(cx - ar)} ${r1(cy)}a${a} ${b} 0 1 0 ${a2} 0a${a} ${b} 0 1 0 ${-a2} 0Z`;
  }
  if (m1 === 0 && m2 === 0) {
    const x = m0 * cx + m4;
    const y = m3 * cy + m5;
    const a = Math.abs(rx * m0);
    const b = Math.abs(ry * m3);
    const ra = r1(a);
    const rb = r1(b);
    const ra2 = r1(2 * a);
    return `M${r1(x - a)} ${r1(y)}a${ra} ${rb} 0 1 0 ${ra2} 0a${ra} ${rb} 0 1 0 ${-ra2} 0Z`;
  }
  if (rx === ry && Math.abs(m0 * m2 + m1 * m3) < 1e-6) {
    const sx = Math.hypot(m0, m1);
    const sy = Math.hypot(m2, m3);
    if (Math.abs(sx - sy) < 1e-6) {
      const x = m0 * cx + m2 * cy + m4;
      const y = m1 * cx + m3 * cy + m5;
      const r = Math.abs(rx * sx);
      const rr = r1(r);
      const r2 = r1(2 * r);
      return `M${r1(x - r)} ${r1(y)}a${rr} ${rr} 0 1 0 ${r2} 0a${rr} ${rr} 0 1 0 ${-r2} 0Z`;
    }
  }
  const parts = new Array<string>(ELLIPSE_SEGMENTS);
  for (let i = 0; i < ELLIPSE_SEGMENTS; i++) {
    const px = cx + rx * COS40[i]!;
    const py = cy + ry * SIN40[i]!;
    const x = m0 * px + m2 * py + m4;
    const y = m1 * px + m3 * py + m5;
    parts[i] = `${i ? "L" : "M"}${r1(x)} ${r1(y)}`;
  }
  return `${parts.join("")}Z`;
}

function transformPath(d: string, m0: number, m1: number, m2: number, m3: number, m4: number, m5: number, ident: boolean): string {
  if (ident) return d;
  const tokens = tokenizePath(d);
  let i = 0;
  let cmd = "";
  let cx = 0;
  let cy = 0;
  let sx = 0;
  let sy = 0;
  let out = "";
  const len = tokens.length;
  const pt = (x: number, y: number) => `${r1(m0 * x + m2 * y + m4)} ${r1(m1 * x + m3 * y + m5)}`;
  let scale = -1;
  while (i < len) {
    const tk = tokens[i]!;
    const ch = tk.charCodeAt(0);
    if ((ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122)) {
      cmd = tk;
      i++;
    }
    const code = cmd.charCodeAt(0);
    const rel = code >= 97;
    const C = rel ? String.fromCharCode(code - 32) : cmd;
    const ox = rel ? cx : 0;
    const oy = rel ? cy : 0;
    if (C === "Z") {
      out += "Z";
      cx = sx;
      cy = sy;
      continue;
    }
    if (C === "M" || C === "L" || C === "T") {
      const x = Number(tokens[i++]) + ox;
      const y = Number(tokens[i++]) + oy;
      out += `${C === "M" ? "M" : C === "T" ? "T" : "L"}${pt(x, y)}`;
      if (C === "M") {
        sx = x;
        sy = y;
        cmd = rel ? "l" : "L";
      }
      cx = x;
      cy = y;
    } else if (C === "H" || C === "V") {
      const v = Number(tokens[i++]);
      const x = C === "H" ? v + (rel ? cx : 0) : cx;
      const y = C === "V" ? v + (rel ? cy : 0) : cy;
      out += `L${pt(x, y)}`;
      cx = x;
      cy = y;
    } else if (C === "C") {
      const x1 = Number(tokens[i++]) + ox, y1 = Number(tokens[i++]) + oy;
      const x2 = Number(tokens[i++]) + ox, y2 = Number(tokens[i++]) + oy;
      const x = Number(tokens[i++]) + ox, y = Number(tokens[i++]) + oy;
      out += `C${pt(x1, y1)} ${pt(x2, y2)} ${pt(x, y)}`;
      cx = x;
      cy = y;
    } else if (C === "S" || C === "Q") {
      const x1 = Number(tokens[i++]) + ox, y1 = Number(tokens[i++]) + oy;
      const x = Number(tokens[i++]) + ox, y = Number(tokens[i++]) + oy;
      out += `${C}${pt(x1, y1)} ${pt(x, y)}`;
      cx = x;
      cy = y;
    } else if (C === "A") {
      const rx = Number(tokens[i++]), ry = Number(tokens[i++]), rot = Number(tokens[i++]);
      const large = Number(tokens[i++]), sweep = Number(tokens[i++]);
      const x = Number(tokens[i++]) + ox, y = Number(tokens[i++]) + oy;
      if (scale < 0) scale = Math.sqrt(Math.abs(m0 * m3 - m1 * m2));
      out += `A${r1(rx * scale)} ${r1(ry * scale)} ${rot} ${large} ${sweep} ${pt(x, y)}`;
      cx = x;
      cy = y;
    } else {
      i++;
    }
  }
  return out;
}

function transformedRectPath(
  x: number,
  y: number,
  rw: number,
  rh: number,
  radius: number,
  m0: number,
  m1: number,
  m2: number,
  m3: number,
  m4: number,
  m5: number,
  ident: boolean,
): string {
  const r = Math.min(radius, rw / 2, rh / 2);
  if (ident) {
    if (r > 0) {
      return `M${x + r} ${y}H${x + rw - r}A${r} ${r} 0 0 1 ${x + rw} ${y + r}V${y + rh - r}A${r} ${r} 0 0 1 ${x + rw - r} ${y + rh}H${x + r}A${r} ${r} 0 0 1 ${x} ${y + rh - r}V${y + r}A${r} ${r} 0 0 1 ${x + r} ${y}Z`;
    }
    return `M${x} ${y}H${x + rw}V${y + rh}H${x}Z`;
  }
  if (m1 === 0 && m2 === 0 && m0 >= 0 && m3 >= 0) {
    const lx = m0 * x + m4;
    const ly = m3 * y + m5;
    const lw = m0 * rw;
    const lh = m3 * rh;
    if (r > 0) {
      const s = Math.sqrt(Math.abs(m0 * m3));
      const rs = r1(r * s);
      const rx = r * m0;
      const ry = r * m3;
      return `M${r1(lx + rx)} ${r1(ly)}L${r1(lx + lw - rx)} ${r1(ly)}A${rs} ${rs} 0 0 1 ${r1(lx + lw)} ${r1(ly + ry)}L${r1(lx + lw)} ${r1(ly + lh - ry)}A${rs} ${rs} 0 0 1 ${r1(lx + lw - rx)} ${r1(ly + lh)}L${r1(lx + rx)} ${r1(ly + lh)}A${rs} ${rs} 0 0 1 ${r1(lx)} ${r1(ly + lh - ry)}L${r1(lx)} ${r1(ly + ry)}A${rs} ${rs} 0 0 1 ${r1(lx + rx)} ${r1(ly)}Z`;
    }
    return `M${r1(lx)} ${r1(ly)}L${r1(lx + lw)} ${r1(ly)}L${r1(lx + lw)} ${r1(ly + lh)}L${r1(lx)} ${r1(ly + lh)}Z`;
  }
  const tp = (px: number, py: number) => `${r1(m0 * px + m2 * py + m4)} ${r1(m1 * px + m3 * py + m5)}`;
  if (r <= 0) {
    return `M${tp(x, y)}L${tp(x + rw, y)}L${tp(x + rw, y + rh)}L${tp(x, y + rh)}Z`;
  }
  const rs = r1(r * Math.sqrt(Math.abs(m0 * m3 - m1 * m2)));
  const p0 = tp(x + r, y);
  return `M${p0}L${tp(x + rw - r, y)}A${rs} ${rs} 0 0 1 ${tp(x + rw, y + r)}L${tp(x + rw, y + rh - r)}A${rs} ${rs} 0 0 1 ${tp(x + rw - r, y + rh)}L${tp(x + r, y + rh)}A${rs} ${rs} 0 0 1 ${tp(x, y + rh - r)}L${tp(x, y + r)}A${rs} ${rs} 0 0 1 ${p0}Z`;
}

function buildScene(commands: unknown, paint: Paint, w: number, h: number) {
  const paths: Path[] = [];
  const overlays: Overlay[] = [];
  let background: string | undefined;
  let m0 = 1, m1 = 0, m2 = 0, m3 = 1, m4 = 0, m5 = 0;
  let ident = true;
  let alpha = 1;
  const stack: number[] = [];

  const scaleOf = () => (ident ? 1 : Math.sqrt(Math.abs(m0 * m3 - m1 * m2)));

  const textColor = paint("text");

  const pushFill = (d: string, fill: string, opacity: number) => {
    paths.push(opacity < 1 ? { d, fill, opacity } : { d, fill });
  };

  type ResolvedStyle = { fill?: string; stroke?: string; width: number; opacity: number; cap: "round" | "butt"; radius: number };
  const resolveStyle = (style: Style, defaultStroke?: string): ResolvedStyle => ({
    fill: paint(style.fill),
    stroke: paint(style.stroke) ?? defaultStroke,
    width: typeof style.width === "number" ? style.width : 1,
    opacity: typeof style.opacity === "number" ? style.opacity : 1,
    cap: style.cap === "round" ? "round" : "butt",
    radius: typeof style.radius === "number" ? style.radius : 0,
  });

  const emitResolved = (d: string, rs: ResolvedStyle) => {
    const opacity = rs.opacity * alpha;
    if (!rs.fill && !rs.stroke) {
      if (textColor) pushFill(d, textColor, opacity);
      return;
    }
    if (rs.fill) pushFill(d, rs.fill, opacity);
    if (rs.stroke) {
      const strokeWidth = rs.width * scaleOf();
      paths.push(opacity < 1 ? { d, stroke: rs.stroke, strokeWidth, cap: rs.cap, opacity } : { d, stroke: rs.stroke, strokeWidth, cap: rs.cap });
    }
  };

  const emit = (d: string, style: Style | null | undefined, defaultStroke?: string) => {
    if (!style) {
      if (defaultStroke) {
        const strokeWidth = scaleOf();
        paths.push(alpha < 1 ? { d, stroke: defaultStroke, strokeWidth, cap: "butt", opacity: alpha } : { d, stroke: defaultStroke, strokeWidth, cap: "butt" });
      } else if (textColor) {
        pushFill(d, textColor, alpha);
      }
      return;
    }
    emitResolved(d, resolveStyle(style, defaultStroke));
  };

  const pt = (x: number, y: number) => (ident ? `${r1(x)} ${r1(y)}` : `${r1(m0 * x + m2 * y + m4)} ${r1(m1 * x + m3 * y + m5)}`);

  const mul = (n0: number, n1: number, n2: number, n3: number, n4: number, n5: number) => {
    const a0 = m0 * n0 + m2 * n1;
    const a1 = m1 * n0 + m3 * n1;
    const a2 = m0 * n2 + m2 * n3;
    const a3 = m1 * n2 + m3 * n3;
    const a4 = m0 * n4 + m2 * n5 + m4;
    const a5 = m1 * n4 + m3 * n5 + m5;
    m0 = a0; m1 = a1; m2 = a2; m3 = a3; m4 = a4; m5 = a5;
    ident = m0 === 1 && m1 === 0 && m2 === 0 && m3 === 1 && m4 === 0 && m5 === 0;
  };

  if (isCompactCanvasCommands(commands)) {
    const a = commands.a;
    const pool = Array.isArray(commands.p) ? commands.p : null;
    const paintedPool = pool ? new Array<string | undefined>(pool.length) : null;
    const resolvedStyles = pool ? new Array<ResolvedStyle | null | undefined>(pool.length) : null;
    const resolvedLineStyles = pool ? new Array<ResolvedStyle | null | undefined>(pool.length) : null;
    const colorAt = (idx: number): string | undefined => {
      if (!pool || idx < 0 || idx >= pool.length) return undefined;
      let c = paintedPool![idx];
      if (c === undefined) {
        c = paint(pool[idx]);
        if (c !== undefined) paintedPool![idx] = c;
      }
      return c;
    };
    const styleAt = (idx: number): Style | null =>
      pool && idx >= 0 && idx < pool.length && pool[idx] && typeof pool[idx] === "object" ? (pool[idx] as Style) : null;
    const resolvedAt = (idx: number, defaultStroke?: string): ResolvedStyle | null => {
      if (!pool || idx < 0 || idx >= pool.length) return null;
      const cache = defaultStroke ? resolvedLineStyles! : resolvedStyles!;
      let rs = cache[idx];
      if (rs === undefined) {
        const raw = pool[idx];
        rs = raw && typeof raw === "object" ? resolveStyle(raw as Style, defaultStroke) : null;
        cache[idx] = rs;
      }
      return rs;
    };
    const strAt = (idx: number): string => (pool && idx >= 0 && idx < pool.length ? String(pool[idx] ?? "") : "");
    const len = a.length;
    let i = 0;
    while (i < len) {
      const op = a[i++];
      switch (op) {
        case CANVAS_OP.circleFill: {
          const cx = a[i++]! * 0.01, cy = a[i++]! * 0.01, rad = a[i++]! * 0.01;
          const fill = colorAt(a[i++]!);
          const pd = ellipsePath(m0, m1, m2, m3, m4, m5, ident, cx, cy, rad, rad);
          if (fill) pushFill(pd, fill, alpha);
          else emit(pd, null);
          break;
        }
        case CANVAS_OP.circle: {
          const cx = a[i++]! * 0.01, cy = a[i++]! * 0.01, rad = a[i++]! * 0.01;
          const rs = resolvedAt(a[i++]!);
          const pd = ellipsePath(m0, m1, m2, m3, m4, m5, ident, cx, cy, rad, rad);
          if (rs) emitResolved(pd, rs);
          else emit(pd, null);
          break;
        }
        case CANVAS_OP.rectFill: {
          const x = a[i++]! * 0.01, y = a[i++]! * 0.01, rw = a[i++]! * 0.01, rh = a[i++]! * 0.01;
          const fill = colorAt(a[i++]!);
          const pd = transformedRectPath(x, y, rw, rh, 0, m0, m1, m2, m3, m4, m5, ident);
          if (fill) pushFill(pd, fill, alpha);
          else emit(pd, null);
          break;
        }
        case CANVAS_OP.rect: {
          const x = a[i++]! * 0.01, y = a[i++]! * 0.01, rw = a[i++]! * 0.01, rh = a[i++]! * 0.01;
          const rs = resolvedAt(a[i++]!);
          const pd = transformedRectPath(x, y, rw, rh, rs ? rs.radius : 0, m0, m1, m2, m3, m4, m5, ident);
          if (rs) emitResolved(pd, rs);
          else emit(pd, null);
          break;
        }
        case CANVAS_OP.ellipseFill: {
          const cx = a[i++]! * 0.01, cy = a[i++]! * 0.01, rx = a[i++]! * 0.01, ry = a[i++]! * 0.01;
          const fill = colorAt(a[i++]!);
          const pd = ellipsePath(m0, m1, m2, m3, m4, m5, ident, cx, cy, rx, ry);
          if (fill) pushFill(pd, fill, alpha);
          else emit(pd, null);
          break;
        }
        case CANVAS_OP.ellipse: {
          const cx = a[i++]! * 0.01, cy = a[i++]! * 0.01, rx = a[i++]! * 0.01, ry = a[i++]! * 0.01;
          const rs = resolvedAt(a[i++]!);
          const pd = ellipsePath(m0, m1, m2, m3, m4, m5, ident, cx, cy, rx, ry);
          if (rs) emitResolved(pd, rs);
          else emit(pd, null);
          break;
        }
        case CANVAS_OP.line: {
          const x1 = a[i++]! * 0.01, y1 = a[i++]! * 0.01, x2 = a[i++]! * 0.01, y2 = a[i++]! * 0.01;
          const rs = resolvedAt(a[i++]!, textColor);
          const pd = `M${pt(x1, y1)}L${pt(x2, y2)}`;
          if (rs) emitResolved(pd, rs);
          else emit(pd, null, textColor);
          break;
        }
        case CANVAS_OP.path: {
          const pd = strAt(a[i++]!);
          const rs = resolvedAt(a[i++]!);
          const tpd = transformPath(pd, m0, m1, m2, m3, m4, m5, ident);
          if (rs) emitResolved(tpd, rs);
          else emit(tpd, null);
          break;
        }
        case CANVAS_OP.poly: {
          const rs = resolvedAt(a[i++]!, textColor);
          const count = a[i++]!;
          let pd = "";
          for (let j = 0; j + 1 < count; j += 2) {
            pd += `${j ? "L" : "M"}${pt(a[i + j]! * 0.01, a[i + j + 1]! * 0.01)}`;
          }
          i += count;
          if (pd) {
            if (rs) emitResolved(pd, rs);
            else emit(pd, null, textColor);
          }
          break;
        }
        case CANVAS_OP.text: {
          const text = strAt(a[i++]!);
          const tx = a[i++]! * 0.01, ty = a[i++]! * 0.01;
          const style = (styleAt(a[i++]!) ?? {}) as Record<string, unknown>;
          const x = ident ? tx : m0 * tx + m2 * ty + m4;
          const y = ident ? ty : m1 * tx + m3 * ty + m5;
          overlays.push({ kind: "text", text, x, y, style, alpha });
          break;
        }
        case CANVAS_OP.image: {
          const src = strAt(a[i++]!);
          const ix = a[i++]! * 0.01, iy = a[i++]! * 0.01, iw = a[i++]! * 0.01, ih = a[i++]! * 0.01;
          const x = ident ? ix : m0 * ix + m2 * iy + m4;
          const y = ident ? iy : m1 * ix + m3 * iy + m5;
          const s = scaleOf();
          overlays.push({ kind: "image", src, x, y, w: iw * s, h: ih * s, alpha });
          break;
        }
        case CANVAS_OP.save:
          stack.push(m0, m1, m2, m3, m4, m5, alpha);
          break;
        case CANVAS_OP.restore:
          if (stack.length >= 7) {
            alpha = stack.pop()!;
            m5 = stack.pop()!;
            m4 = stack.pop()!;
            m3 = stack.pop()!;
            m2 = stack.pop()!;
            m1 = stack.pop()!;
            m0 = stack.pop()!;
            ident = m0 === 1 && m1 === 0 && m2 === 0 && m3 === 1 && m4 === 0 && m5 === 0;
          }
          break;
        case CANVAS_OP.translate:
          mul(1, 0, 0, 1, a[i++]! * 0.01, a[i++]! * 0.01);
          break;
        case CANVAS_OP.rotate: {
          const rad = a[i++]! * 0.001;
          const c = Math.cos(rad);
          const s = Math.sin(rad);
          mul(c, s, -s, c, 0, 0);
          break;
        }
        case CANVAS_OP.scale:
          mul(a[i++]! * 0.001, 0, 0, a[i++]! * 0.001, 0, 0);
          break;
        case CANVAS_OP.alpha:
          alpha = Math.max(0, Math.min(1, a[i++]! * 0.001));
          break;
        case CANVAS_OP.clear: {
          paths.length = 0;
          overlays.length = 0;
          const idx = a[i++]!;
          background = idx >= 0 ? colorAt(idx) : undefined;
          break;
        }
        default:
          return { paths, overlays, background, w, h };
      }
    }
    return { paths, overlays, background, w, h };
  }

  if (!Array.isArray(commands)) return { paths, overlays, background, w, h };

  for (let idx = 0; idx < commands.length; idx++) {
    const raw = commands[idx];
    if (!Array.isArray(raw)) continue;
    const op = raw[0];
    const n = (k: number) => (typeof raw[k] === "number" ? (raw[k] as number) : 0);
    switch (op) {
      case "clear":
        paths.length = 0;
        overlays.length = 0;
        background = paint(raw[1]) ?? undefined;
        break;
      case "rect": {
        const x = n(1), y = n(2), rw = n(3), rh = n(4);
        const style = (raw[5] ?? null) as Style | null;
        const rad = style && typeof style.radius === "number" ? style.radius : 0;
        emit(transformedRectPath(x, y, rw, rh, rad, m0, m1, m2, m3, m4, m5, ident), style);
        break;
      }
      case "circle":
        emit(ellipsePath(m0, m1, m2, m3, m4, m5, ident, n(1), n(2), n(3), n(3)), raw[4] as Style | undefined);
        break;
      case "ellipse":
        emit(ellipsePath(m0, m1, m2, m3, m4, m5, ident, n(1), n(2), n(3), n(4)), raw[5] as Style | undefined);
        break;
      case "line": {
        emit(`M${pt(n(1), n(2))}L${pt(n(3), n(4))}`, raw[5] as Style | undefined, textColor);
        break;
      }
      case "poly": {
        const pts = Array.isArray(raw[1]) ? (raw[1] as number[]) : [];
        let pd = "";
        for (let i = 0; i + 1 < pts.length; i += 2) pd += `${i ? "L" : "M"}${pt(pts[i]!, pts[i + 1]!)}`;
        if (pd) emit(pd, raw[2] as Style | undefined, textColor);
        break;
      }
      case "path":
        emit(transformPath(String(raw[1] ?? ""), m0, m1, m2, m3, m4, m5, ident), raw[2] as Style | undefined);
        break;
      case "text": {
        const tx = n(2), ty = n(3);
        const x = ident ? tx : m0 * tx + m2 * ty + m4;
        const y = ident ? ty : m1 * tx + m3 * ty + m5;
        overlays.push({ kind: "text", text: String(raw[1] ?? ""), x, y, style: (raw[4] ?? {}) as Record<string, unknown>, alpha });
        break;
      }
      case "image": {
        const ix = n(2), iy = n(3);
        const x = ident ? ix : m0 * ix + m2 * iy + m4;
        const y = ident ? iy : m1 * ix + m3 * iy + m5;
        const s = scaleOf();
        overlays.push({ kind: "image", src: String(raw[1] ?? ""), x, y, w: n(4) * s, h: n(5) * s, alpha });
        break;
      }
      case "save":
        stack.push(m0, m1, m2, m3, m4, m5, alpha);
        break;
      case "restore":
        if (stack.length >= 7) {
          alpha = stack.pop()!;
          m5 = stack.pop()!;
          m4 = stack.pop()!;
          m3 = stack.pop()!;
          m2 = stack.pop()!;
          m1 = stack.pop()!;
          m0 = stack.pop()!;
          ident = m0 === 1 && m1 === 0 && m2 === 0 && m3 === 1 && m4 === 0 && m5 === 0;
        }
        break;
      case "translate":
        mul(1, 0, 0, 1, n(1), n(2));
        break;
      case "rotate": {
        const c = Math.cos(n(1));
        const s = Math.sin(n(1));
        mul(c, s, -s, c, 0, 0);
        break;
      }
      case "scale":
        mul(n(1), 0, 0, n(2), 0, 0);
        break;
      case "alpha":
        alpha = Math.max(0, Math.min(1, n(1)));
        break;
      default:
        break;
    }
  }
  return { paths, overlays, background, w, h };
}

export type SubscribeCanvas = (canvasId: number, listener: ViewCanvasListener) => () => void;
export type CanvasBinding = { nodeId: number; w: number; h: number; palette: Record<string, string>; textColor: string; hasBg: boolean };
export type BindCanvas = (canvasId: number, binding: CanvasBinding | null) => () => void;

export function ViewCanvas({
  p,
  paint,
  onPointer,
  subscribeCanvas,
  bindCanvas,
  sealed = false,
}: {
  p: Record<string, unknown>;
  paint: Paint;
  onPointer?: (v: unknown) => void;
  subscribeCanvas?: SubscribeCanvas;
  bindCanvas?: BindCanvas;
  sealed?: boolean;
}) {
  const t = useTokens();
  const w = typeof p.width === "number" ? p.width : 300;
  const h = typeof p.height === "number" ? p.height : 150;
  const [shown, setShown] = useState(w);
  const scale = p.fit ? shown / w : 1;
  const still = useStill(p.commands);
  // The last frame drawn directly, over the commands the tree had then: until the tree brings new
  // commands, a render (a theme change, a resize) draws that frame, not the older one in `p`.
  const direct = useRef<{ base: unknown; commands: unknown } | null>(null);
  if (direct.current && direct.current.base !== p.commands) direct.current = null;
  const commands = direct.current ? direct.current.commands : p.commands;
  const scene = useMemo(() => buildScene(commands, paint, w, h), [commands, paint, w, h]);
  const fill = scene.background ?? paint(p.background);

  const vecRef = useRef<HostElement | null>(null);
  const usedDirect = useRef(false);
  const lastDirectPaths = useRef<Path[] | null>(null);
  const live = useRef({ paint, w, h, base: p.commands, overlaysLen: scene.overlays.length, background: scene.background });
  live.current = { paint, w, h, base: p.commands, overlaysLen: scene.overlays.length, background: scene.background };

  const cid = typeof p.$c === "number" ? p.$c : null;
  const palette = useMemo(
    () => ({
      text: t.c.foreground,
      muted: t.c.textWeak,
      accent: t.c.interactive,
      danger: t.c.destructive,
      success: t.c.success,
      warning: t.c.warning,
      surface: t.c.card,
      subtle: mix(t.c.foreground, 5, t.c.background),
      border: t.c.border,
      background: t.c.background,
    }),
    [t],
  );
  const hasOverlays = scene.overlays.length > 0;
  const hasBg = Boolean(scene.background);
  useLayoutEffect(() => {
    if (!bindCanvas || cid === null || hasOverlays) return;
    const vec = vecRef.current;
    if (!vec) return;
    return bindCanvas(cid, { nodeId: vec.id, w, h, palette, textColor: t.c.foreground, hasBg });
  }, [bindCanvas, cid, w, h, palette, t.c.foreground, hasBg, hasOverlays]);
  useEffect(() => {
    if (!subscribeCanvas || cid === null) return;
    return subscribeCanvas(cid, (commands) => {
      const vec = vecRef.current;
      if (!vec) return false;
      const cur = live.current;
      const next = buildScene(commands, cur.paint, cur.w, cur.h);
      if (next.overlays.length > 0 || cur.overlaysLen > 0 || next.background !== cur.background) return false;
      usedDirect.current = true;
      direct.current = { base: cur.base, commands };
      lastDirectPaths.current = next.paths;
      vec.set({ paths: next.paths, cache: false });
      return true;
    });
  }, [subscribeCanvas, cid]);

  useLayoutEffect(() => {
    if (usedDirect.current && vecRef.current && lastDirectPaths.current !== scene.paths) {
      lastDirectPaths.current = scene.paths;
      vecRef.current.set({ paths: scene.paths });
    }
  }, [scene.paths]);

  const toCanvas = (x: number, y: number) => ({ x: Math.round((x / scale) * 10) / 10, y: Math.round((y / scale) * 10) / 10 });
  return (
    <col
      w={p.fit ? "full" : w}
      {...(p.fit ? { aspect: w / h } : { h })}
      clip={0}
      {...(fill ? { fill } : {})}
      {...(p.fit ? { onSize: (l: { w: number }) => setShown(l.w) } : {})}
      {...(onPointer
        ? {
            cursor: "crosshair",
            ...ownDrag((d) => onPointer({ type: d.phase === "start" ? "down" : d.phase === "end" ? "up" : "move", ...toCanvas(d.x, d.y) })),
          }
        : {})}
    >
      {/* A canvas drawn frame by frame straight to its vector (subscribeCanvas) isn't still. */}
      <vector ref={vecRef} w={w * scale} h={h * scale} viewBox={[w, h]} paths={scene.paths} cache={still && !usedDirect.current} inert />
      {scene.overlays.map((o, i) => {
        if (o.kind === "image") return sealed && !isContainedSource(o.src) ? null : <image key={i} src={o.src} referrer="none" absolute={{ left: o.x * scale, top: o.y * scale }} w={o.w * scale} h={o.h * scale} fit="cover" opacity={o.alpha} inert />;
        const size = (typeof o.style.size === "number" ? o.style.size : 13) * scale;
        const align = o.style.align;
        const box = 400 * scale;
        const left = align === "center" ? o.x * scale - box / 2 : align === "end" ? o.x * scale - box : o.x * scale;
        return (
          <text
            key={i}
            absolute={{ left, top: o.y * scale - size * 0.82 }}
            w={box}
            size={size}
            lineHeight={size * 1.2}
            weight={typeof o.style.weight === "number" ? o.style.weight : 400}
            color={paint(o.style.color) ?? t.c.foreground}
            {...(o.style.mono ? { family: font.mono } : {})}
            textAlign={align === "center" ? "center" : align === "end" ? "end" : "start"}
            opacity={o.alpha}
            nowrap
            inert
          >
            {o.text}
          </text>
        );
      })}
    </col>
  );
}
