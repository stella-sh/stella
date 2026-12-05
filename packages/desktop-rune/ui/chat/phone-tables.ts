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

/**
 * `cell` (raw Markdown) with its breaks limited: `whole` keeps it on one line; otherwise words
 * join into runs of at least `run` visible characters, with a real space only between runs.
 * Link targets, autolinks and HTML tags keep their spaces.
 */
export function limitCellBreaks(cell: string, whole: boolean, run: number): string {
  let out = "";
  let runLen = 0;
  let i = 0;
  const n = cell.length;
  while (i < n) {
    const ch = cell[i]!;
    // A link's `](target "title")`: copied as is.
    if (ch === "]" && cell[i + 1] === "(") {
      let depth = 0;
      let j = i + 1;
      for (; j < n; j++) {
        if (cell[j] === "\\") { j++; continue; }
        if (cell[j] === "(") depth++;
        else if (cell[j] === ")" && --depth === 0) break;
      }
      out += cell.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    // `<https://…>` autolinks and inline HTML tags: copied as is.
    if (ch === "<" && /^<(?:[a-zA-Z][a-zA-Z0-9+.-]*:|\/?[a-zA-Z])/.test(cell.slice(i, i + 12))) {
      const end = cell.indexOf(">", i);
      if (end > i) {
        out += cell.slice(i, end + 1);
        i = end + 1;
        continue;
      }
    }
    if (ch === "\\" && i + 1 < n) {
      out += cell.slice(i, i + 2);
      runLen++;
      i += 2;
      continue;
    }
    if (ch === " " || ch === "\t") {
      // Keep leading and trailing spaces (they pad the pipes) and collapse nothing.
      const before = out.trim().length > 0;
      const after = cell.slice(i + 1).trim().length > 0;
      if (!before || !after) {
        out += ch;
        i++;
        continue;
      }
      if (!whole && runLen >= run) {
        out += " ";
        runLen = 0;
      } else {
        out += NBSP;
        runLen++;
      }
      i++;
      continue;
    }
    out += ch;
    if (!/[*_`~]/.test(ch)) runLen++;
    // Dashes and slashes are break opportunities too: inside a whole cell, join what follows.
    if (whole && /[-–—/]/.test(ch) && i + 1 < n && /\S/.test(cell[i + 1]!)) out += WORD_JOINER;
    i++;
  }
  return out;
}

/** A row's cells (raw, padding kept), split on pipes that aren't escaped, without its outer pipes. */
function splitRow(body: string): { lead: string; cells: string[]; trail: string } {
  const lead = body.match(/^\s*\|?/)![0];
  const trailMatch = body.slice(lead.length).match(/(?<!\\)\|?\s*$/);
  const trail = trailMatch ? trailMatch[0] : "";
  const inner = body.slice(lead.length, body.length - trail.length);
  const cells: string[] = [];
  let cur = "";
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (ch === "\\" && i + 1 < inner.length) {
      cur += ch + inner[i + 1];
      i++;
    } else if (ch === "|") {
      cells.push(cur);
      cur = "";
    } else cur += ch;
  }
  cells.push(cur);
  return { lead, cells, trail };
}

type Cell = { raw: string; visible: string; figure: boolean };

/** The widest unbreakable run a cell leaves, in characters, under `mode`. */
function cellFit(c: Cell, mode: Mode): number {
  const len = [...c.visible].length;
  if (c.figure || len <= mode.nowrap) return len;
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

/** One table's rows (lines without the quote/indent prefix), its cells' breaks limited for `avail` points. */
function limitTable(rows: string[], avail: number, fontSize: number, pad: number): string[] {
  const parsed = rows.map((r, i) => (i === 1 ? null : splitRow(r)));
  const cells: (Cell[] | null)[] = parsed.map((p) =>
    p ? p.cells.map((raw) => { const visible = visibleCellText(raw); return { raw, visible, figure: isFigureCell(visible) }; }) : null,
  );
  const cols = Math.max(0, ...cells.map((r) => r?.length ?? 0));
  const charW = fontSize * CHAR_EM;
  const widthAt = (mode: Mode) => {
    let total = 0;
    for (let j = 0; j < cols; j++) {
      let fit = 0;
      for (const r of cells) if (r?.[j]) fit = Math.max(fit, cellFit(r[j]!, mode));
      total += fit * charW + pad;
    }
    return total;
  };
  const scrolls = widthAt(FITS) > avail;
  const mode = scrolls ? SCROLLS : FITS;
  return rows.map((row, i) => {
    const p = parsed[i];
    const r = cells[i];
    if (!p || !r) return row;
    const out = r.map((c) => limitCellBreaks(c.raw, c.figure || [...c.visible].length <= mode.nowrap, scrolls ? mode.run : 0));
    return p.lead + out.join("|") + p.trail;
  });
}

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const PREFIX = /^[ \t>]*/;

/**
 * `src` with every GFM table's cells limited as the module comment says, for tables laid out in
 * `avail` points at `fontSize` with `pad` points between columns. Code blocks are left alone.
 */
export function phoneTableSource(src: string, avail: number, fontSize: number, pad: number): string {
  if (!(avail > 0) || !markdownHasTable(src)) return src;
  const lines = src.split("\n");
  let fence = "";
  let changed = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const f = line.match(FENCE);
    if (fence) {
      if (f && f[1]![0] === fence[0] && f[1]!.length >= fence.length && line.trim() === f[1]) fence = "";
      continue;
    }
    if (f) {
      fence = f[1]!;
      continue;
    }
    const next = lines[i + 1];
    if (!line.includes("|") || next === undefined || !next.includes("-") || !DELIMITER_ROW.test(next)) continue;
    let end = i + 2;
    while (end < lines.length && lines[end]!.trim() !== "" && lines[end]!.includes("|") && !FENCE.test(lines[end]!)) end++;
    const prefixes = lines.slice(i, end).map((l) => l.match(PREFIX)![0]);
    const bodies = lines.slice(i, end).map((l, k) => l.slice(prefixes[k]!.length));
    const limited = limitTable(bodies, avail, fontSize, pad);
    for (let k = 0; k < limited.length; k++) {
      const next = prefixes[k]! + limited[k]!;
      if (next !== lines[i + k]) {
        lines[i + k] = next;
        changed = true;
      }
    }
    i = end - 1;
  }
  return changed ? lines.join("\n") : src;
}