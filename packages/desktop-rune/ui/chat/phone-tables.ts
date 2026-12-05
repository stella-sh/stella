import { DELIMITER_ROW, markdownHasTable } from "../kit/markdown-table-width";

/**
 * Phone chat tables: which cells may wrap, decided before the engine lays the table out.
 *
 * The engine sizes each column between its content's one-line width and its widest unbreakable
 * run, and lets a table that still doesn't fit scroll sideways (`tableWidthStyle`). On a phone's
 * ~340 pt bubble that run is a single word, so a table of figures shrank to fit by stacking
 * `2.48 s · 6.2 s · .104` into three lines and splitting `12.3 s` from its unit. Here a cell's
 * spaces become no-break spaces wherever a break would hurt reading:
 * - figures (`2.48 s · 6.2 s`, `$1,200/mo`, `RTX 5090`) and short labels never wrap;
 * - longer prose wraps freely while the table fits the bubble.
 * A table that can't fit even with its prose at short lines scrolls sideways; its labels then stay
 * whole up to a longer length, and its prose wraps only between runs of a few words, so a column
 * never narrows to one word.
 *
 * Only display text changes: code spans, link targets, reference labels, autolinks and HTML stay
 * byte for byte, and anything that isn't plainly a table row is left alone.
 */

const NBSP = "\u00a0";
const WORD_JOINER = "\u2060";

/** A cell up to this long is a figure when every word is one: has a digit, or is a unit or mark of up to 3 characters. */
const FIGURE_MAX = 40;

/** `nowrap`: the longest label kept whole; `run`: the shortest prose line it allows, in characters. */
type Mode = { nowrap: number; run: number };
/**
 * The table fits when its prose may narrow to lines of about 12 characters: labels up to 16 stay
 * whole and prose wraps freely in the width the engine shares out (`run` is only for the check).
 */
const FITS: Mode = { nowrap: 16, run: 12 };
/** The table scrolls anyway: labels up to 24 stay whole, prose lines run about 20+ characters. */
const SCROLLS: Mode = { nowrap: 24, run: 20 };

/** Rough advance of one character as a share of the font size (system sans, mixed text and figures). */
const CHAR_EM = 0.55;

/** What a cell shows, roughly: Markdown marks and link targets dropped, escapes resolved. */
export function visibleCellText(cell: string): string {
  return cell
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<((?:https?|mailto):[^>\s]*)>/g, "$1")
    .replace(/<\/?[a-zA-Z][^>]*>/g, "")
    .replace(/(\*\*|__|~~|`)/g, "")
    .replace(/(^|[\s(])[*_](?=\S)|(?<=\S)[*_](?=$|[\s).,;:!?])/g, "$1")
    .replace(/\\([\\|*_`~[\]()<>#+\-.!])/g, "$1")
    .trim();
}

const isFigureWord = (w: string) => /\d/.test(w) || [...w].length <= 3;

/** A short cell of figures and units: `2.48 s · 6.2 s · .104`, `10–20 ms`, `RTX 5090`, `$12/mo`. */
export function isFigureCell(visible: string): boolean {
  if (!visible || visible.length > FIGURE_MAX || !/\d/.test(visible)) return false;
  return visible.split(/\s+/).every(isFigureWord);
}

/** The index just past the `]` closing the `[` at `open`, or -1. */
function closeBracket(s: string, open: number): number {
  let depth = 0;
  for (let j = open; j < s.length; j++) {
    const ch = s[j];
    if (ch === "\\") j++;
    else if (ch === "`") {
      const end = codeSpanEnd(s, j);
      if (end > j) j = end - 1;
    } else if (ch === "[") depth++;
    else if (ch === "]" && --depth === 0) return j + 1;
  }
  return -1;
}

/** The index just past the code span opening at `at` (a run of backticks), or -1 when it never closes. */
function codeSpanEnd(s: string, at: number): number {
  let n = 0;
  while (s[at + n] === "`") n++;
  const fence = "`".repeat(n);
  let from = at + n;
  for (;;) {
    const hit = s.indexOf(fence, from);
    if (hit < 0) return -1;
    let run = 0;
    while (s[hit + run] === "`") run++;
    if (run === n) return hit + n;
    from = hit + run;
  }
}

/** The index just past `(target "title")` opening at `open`, or -1. */
function closeParen(s: string, open: number): number {
  let depth = 0;
  for (let j = open; j < s.length; j++) {
    if (s[j] === "\\") j++;
    else if (s[j] === "(") depth++;
    else if (s[j] === ")" && --depth === 0) return j + 1;
  }
  return -1;
}

/**
 * `cell` (raw Markdown) with its breaks limited: `whole` keeps it on one line; otherwise words
 * join into runs of at least `run` visible characters, with a real space only between runs.
 */
export function limitCellBreaks(cell: string, whole: boolean, run: number): string {
  const first = cell.search(/\S/);
  if (first < 0) return cell;
  const last = cell.trimEnd().length - 1;
  let out = cell.slice(0, first);
  let runLen = 0;
  const verbatim = (from: number, to: number) => {
    out += cell.slice(from, to);
    runLen += to - from;
    return to;
  };
  let i = first;
  while (i <= last) {
    const ch = cell[i]!;
    if (ch === "\\" && i < last) {
      i = verbatim(i, i + 2);
      continue;
    }
    if (ch === "`") {
      const end = codeSpanEnd(cell, i);
      if (end > 0) {
        i = verbatim(i, end);
        continue;
      }
    }
    if (ch === "[" || (ch === "!" && cell[i + 1] === "[")) {
      const open = ch === "!" ? i + 1 : i;
      const close = closeBracket(cell, open);
      if (close > 0) {
        if (cell[close] === "(") {
          // An inline link: its text is display text, its target is copied as is.
          const end = closeParen(cell, close);
          if (end > 0) {
            out += cell.slice(i, open + 1);
            out += limitCellBreaks(cell.slice(open + 1, close - 1), whole, run);
            out += "]";
            i = verbatim(close, end);
            continue;
          }
        }
        // A reference link (`[text][label]`, `[label][]`, `[label]`): its text is its label too.
        let end = close;
        if (cell[end] === "[") {
          const ref = closeBracket(cell, end);
          if (ref > 0) end = ref;
        }
        i = verbatim(i, end);
        continue;
      }
    }
    // `<https://…>` autolinks and inline HTML tags.
    if (ch === "<" && /^<(?:[a-zA-Z][a-zA-Z0-9+.-]*:|\/?[a-zA-Z])/.test(cell.slice(i, i + 12))) {
      const end = cell.indexOf(">", i);
      if (end > i) {
        i = verbatim(i, end + 1);
        continue;
      }
    }
    if (ch === " " || ch === "\t") {
      if (!whole && runLen >= run) {
        out += ch;
        runLen = 0;
      } else {
        out += NBSP;
        runLen++;
      }
      i++;
      continue;
    }
    out += ch;
    if (!/[*_~]/.test(ch)) runLen++;
    // Dashes and slashes are break opportunities too: inside a whole cell, join what follows.
    if (whole && /[-–—/]/.test(ch) && i < last && /\S/.test(cell[i + 1]!)) out += WORD_JOINER;
    i++;
  }
  return out + cell.slice(last + 1);
}

/** A row's cells (raw, padding kept), split on pipes that aren't escaped (as GFM splits, code spans included), without its outer pipes. */
function splitRow(body: string): { lead: string; cells: string[]; trail: string } {
  const lead = body.match(/^\s*\|?/)![0];
  const trailMatch = body.slice(lead.length).match(/(?<!\\)\|?\s*$/);
  const trail = trailMatch ? trailMatch[0] : "";
  const inner = body.slice(lead.length, body.length - trail.length);
  const cells: string[] = [];
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === "\\") i++;
    else if (ch === "|") {
      cells.push(inner.slice(start, i));
      start = i + 1;
    }
  }
  cells.push(inner.slice(start));
  return { lead, cells, trail };
}

type Cell = { raw: string; visible: string; len: number; figure: boolean };

/** The widest unbreakable run a cell leaves, in characters, under `mode`. */
function cellFit(c: Cell, mode: Mode): number {
  if (c.figure || c.len <= mode.nowrap) return c.len;
  let widest = 0;
  let runLen = 0;
  for (const w of c.visible.split(/\s+/)) {
    const wl = [...w].length;
    runLen = runLen === 0 ? wl : runLen + 1 + wl;
    if (runLen >= mode.run) {
      widest = Math.max(widest, runLen);
      runLen = 0;
    }
  }
  return Math.max(widest, runLen);
}

/** One table's rows (lines without the quote/indent prefix or CR; row 1 is the delimiter), its cells' breaks limited for `avail` points. */
function limitTable(rows: string[], avail: number, fontSize: number, pad: number): string[] {
  const parsed = rows.map((r, i) => (i === 1 ? null : splitRow(r)));
  const cells = parsed.map((p) =>
    p
      ? p.cells.map((raw): Cell => {
          const visible = visibleCellText(raw);
          return { raw, visible, len: [...visible].length, figure: isFigureCell(visible) };
        })
      : null,
  );
  const charW = fontSize * CHAR_EM;
  const fits: number[] = [];
  for (const r of cells) r?.forEach((c, j) => (fits[j] = Math.max(fits[j] ?? 0, cellFit(c, FITS))));
  const scrolls = fits.reduce((sum, f) => sum + f * charW + pad, 0) > avail;
  const mode = scrolls ? SCROLLS : FITS;
  return rows.map((row, i) => {
    const p = parsed[i];
    const r = cells[i];
    if (!p || !r) return row;
    const out = r.map((c) => limitCellBreaks(c.raw, c.figure || c.len <= mode.nowrap, scrolls ? mode.run : 0));
    return p.lead + out.join("|") + p.trail;
  });
}

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
/** A line's quote markers (`> `, nested too); indentation stays in the body. */
const PREFIX = /^(?: {0,3}> ?)*/;
/** A line that starts another block, which ends a table: a heading, quote, list item, fence, rule or HTML block. */
const OTHER_BLOCK = /^ {0,3}(?:#{1,6}(?:\s|$)|>|[-*+](?:\s|$)|\d{1,9}[.)](?:\s|$)|`{3,}|~{3,}|<[a-zA-Z/!?]|(?:[-*_][ \t]*){3,}$)/;

const columnCount = (row: string) => splitRow(row).cells.length;

/**
 * `src` with every GFM table's cells limited as the module comment says, for tables laid out in
 * `avail` points at `fontSize` with `pad` points between columns. Code blocks (fenced, in quotes
 * too, or indented) and anything that isn't plainly a table are left alone.
 */
export function phoneTableSource(src: string, avail: number, fontSize: number, pad: number): string {
  if (!(avail > 0) || !markdownHasTable(src)) return src;
  const lines = src.split("\n");
  const crOf = (l: string) => (l.endsWith("\r") ? "\r" : "");
  const strip = (l: string) => (l.endsWith("\r") ? l.slice(0, -1) : l);
  let fence = "";
  let fencePrefix = "";
  let prevBlank = true;
  let inIndented = false;
  let changed = false;
  for (let i = 0; i < lines.length; i++) {
    const line = strip(lines[i]!);
    const prefix = line.match(PREFIX)![0];
    const body = line.slice(prefix.length);
    if (fence) {
      const f = body.match(FENCE);
      if (prefix === fencePrefix && f && f[1]![0] === fence[0] && f[1]!.length >= fence.length && body.trim() === f[1]) fence = "";
      continue;
    }
    const f = body.match(FENCE);
    if (f) {
      fence = f[1]!;
      fencePrefix = prefix;
      prevBlank = false;
      continue;
    }
    const blank = body.trim() === "";
    // Indented code: four or more spaces (or a tab) starting after a blank line.
    if (/^(?: {4}|\t)/.test(body) && (prevBlank || inIndented)) {
      inIndented = true;
      prevBlank = false;
      continue;
    }
    if (!blank) inIndented = false;
    const next = lines[i + 1] === undefined ? undefined : strip(lines[i + 1]!);
    const isHeader =
      body.includes("|") &&
      next !== undefined &&
      next.startsWith(prefix) &&
      next.includes("-") &&
      DELIMITER_ROW.test(next) &&
      !/^ {4}/.test(next.slice(prefix.length)) &&
      columnCount(body) === columnCount(next.slice(prefix.length));
    if (!isHeader) {
      prevBlank = blank;
      continue;
    }
    let end = i + 2;
    while (end < lines.length) {
      const l = strip(lines[end]!);
      if (!l.startsWith(prefix)) break;
      const b = l.slice(prefix.length);
      if (b.trim() === "" || !b.includes("|") || OTHER_BLOCK.test(b) || /^ {4}/.test(b)) break;
      end++;
    }
    const bodies = lines.slice(i, end).map((l) => strip(l).slice(prefix.length));
    const limited = limitTable(bodies, avail, fontSize, pad);
    for (let k = 0; k < limited.length; k++) {
      const next = prefix + limited[k]! + crOf(lines[i + k]!);
      if (next !== lines[i + k]) {
        lines[i + k] = next;
        changed = true;
      }
    }
    i = end - 1;
    prevBlank = false;
  }
  return changed ? lines.join("\n") : src;
}