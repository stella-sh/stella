import { parseColor } from "@stella/theme";
import type { Run } from "../rune";

export type TextLink = { start: number; end: number; href: string };

const START = /https?:\/\/|www\./gi;
const STOP = /[\s<>"`\u201c\u201d\u00ab\u00bb]/;
const LIST_SEPARATORS = new Set([",", ";", "|"]);
const FRESH = /https?:\/\/|www\./iy;
const TRAILING = new Set([".", ",", ";", ":", "!", "?", "'", "*", "\u2018", "\u2019", "\u2026", "\u3002", "\uff0c"]);
const CLOSERS: Record<string, string> = { ")": "(", "]": "[", "}": "{" };
const GLUED = /[\p{L}\p{N}_.@/:\-]/u;

const trimEnd = (url: string): string => {
  const opened: Record<string, number> = { "(": 0, "[": 0, "{": 0 };
  const closed: Record<string, number> = { ")": 0, "]": 0, "}": 0 };
  for (let i = 0; i < url.length; i += 1) {
    const ch = url[i]!;
    if (ch in opened) opened[ch]! += 1;
    else if (ch in closed) closed[ch]! += 1;
  }
  let end = url.length;
  while (end > 0) {
    const last = url[end - 1]!;
    if (TRAILING.has(last)) {
      end -= 1;
      continue;
    }
    const opener = CLOSERS[last];
    if (opener && closed[last]! > opened[opener]!) {
      closed[last]! -= 1;
      end -= 1;
      continue;
    }
    break;
  }
  return url.slice(0, end);
};

const freshAt = (text: string, i: number): boolean => {
  FRESH.lastIndex = i;
  return FRESH.test(text);
};

const hasHost = (url: string, bare: boolean): boolean => {
  const rest = bare ? url.slice(4) : url.replace(/^https?:\/\//i, "");
  const host = rest.split(/[/?#]/, 1)[0] ?? "";
  if (!/[\p{L}\p{N}]/u.test(host)) return false;
  return !bare || /\.[\p{L}\p{N}]/u.test(host);
};

export function findTextLinks(text: string): TextLink[] {
  const out: TextLink[] = [];
  START.lastIndex = 0;
  for (let m = START.exec(text); m; m = START.exec(text)) {
    const start = m.index;
    const prev = start > 0 ? text[start - 1] : "";
    let end = start + m[0].length;
    while (end < text.length && !STOP.test(text[end]!) && !(LIST_SEPARATORS.has(text[end]!) && freshAt(text, end + 1))) end += 1;
    START.lastIndex = end;
    if (prev && GLUED.test(prev)) continue;
    const url = trimEnd(text.slice(start, end));
    const bare = m[0].toLowerCase() === "www.";
    if (!hasHost(url, bare)) continue;
    out.push({ start, end: start + url.length, href: bare ? `https://${url}` : url });
  }
  return out;
}

export function withLinkRuns(runs: Run[], look: { c: string; u: string }): Run[] {
  let out: Run[] | null = null;
  runs.forEach((run, i) => {
    const links = run.href || run.bg ? [] : findTextLinks(run.t);
    if (links.length === 0) {
      out?.push(run);
      return;
    }
    out ??= runs.slice(0, i);
    let cursor = 0;
    for (const link of links) {
      if (link.start > cursor) out.push({ ...run, t: run.t.slice(cursor, link.start) });
      out.push({ ...run, t: run.t.slice(link.start, link.end), href: link.href, c: look.c, u: look.u });
      cursor = link.end;
    }
    if (cursor < run.t.length) out.push({ ...run, t: run.t.slice(cursor) });
  });
  return out ?? runs;
}

export function linkHref(runs: Run[], link: string): string | undefined {
  const m = /^l(\d+)$/.exec(link);
  if (!m) return link;
  let n = Number(m[1]);
  for (const run of runs) if (run.href && n-- === 0) return run.href;
  return undefined;
}

const channel = (v: number) => {
  const s = v / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
};
const luminance = (c: { r: number; g: number; b: number }) => 0.2126 * channel(c.r) + 0.7152 * channel(c.g) + 0.0722 * channel(c.b);

export function contrastRatio(a: string, b: string): number {
  const x = parseColor(a);
  const y = parseColor(b);
  if (!x || !y || x.a < 1 || y.a < 1) return 0;
  const [hi, lo] = [luminance(x), luminance(y)].sort((p, q) => q - p) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

export function bubbleLinkLook(interactive: string, fill: string, text: string): { c: string; u: string } {
  const c = contrastRatio(interactive, fill) >= 4.5 ? interactive : text;
  return { c, u: c };
}
