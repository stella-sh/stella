// Program text without comments, indentation or the spaces between tokens that need none, on the
// same lines: PsychoScript on phone binaries without `Program::with_prelude` (iOS 1.1.9 and older)
// counts the runtime against its 256 KiB program limit, so the runtime is generated this way
// (scripts/gen-runtime.ts) and a view's own module is too when its program would be over the limit.
// Works on Sucrase's tokens: strings, templates and regexes stay byte for byte, every line break
// stays, and the result is checked to have the same tokens on the same lines, so it runs the same and
// an error's line is the same line.
/// <reference path="./sucrase-parser.d.ts" />
import { parse } from "sucrase/dist/parser";

/** Per line of the compacted text: [compacted column, original column] of each token's start, 0-based. */
export type CompactColumns = Array<Array<[number, number]>>;

type Token = { start: number; end: number; type: number };
const tokensOf = (text: string): Token[] => parse(text, false, false, false).tokens.filter((t) => t.end > t.start);

const WORD = /[\w$\u0080-\uffff]/u;
/** Whether `next` written right after `prev` (on one line) would read as other tokens. */
function needsSpace(prev: string, next: string): boolean {
  const a = prev[prev.length - 1]!;
  const b = next[0]!;
  if (WORD.test(a) && WORD.test(b)) return true;
  // `a + +b`, `a - -b`, `x / /re/`, `a / *b`, `1 .x`, `c ? .5 : 1`, `<!--`, `-->`.
  if ((a === "+" || a === "-") && b === a) return true;
  if (a === "/" && (b === "/" || b === "*")) return true;
  if (b === "." && /^\d/u.test(prev)) return true;
  if (a === "?" && b === ".") return true;
  if (a === "<" && b === "!") return true;
  if (a === "-" && b === ">") return true;
  return false;
}

/** `text` compacted, with where each token moved, or an error when the result wouldn't be the same program. */
export function compactProgram(text: string, name = "program"): { code: string; columns: CompactColumns } {
  const tokens = tokensOf(text);
  let out = "";
  let at = 0;
  let prev = "";
  let lineStartOut = 0;
  let lineStartIn = 0;
  const columns: CompactColumns = [[]];
  for (const token of tokens) {
    const between = text.slice(at, token.start);
    const word = text.slice(token.start, token.end);
    let breaks = 0;
    for (let i = between.indexOf("\n"); i >= 0; i = between.indexOf("\n", i + 1)) breaks++;
    if (breaks > 0) {
      out += "\n".repeat(breaks);
      for (let i = 0; i < breaks; i++) columns.push([]);
      lineStartOut = out.length;
      lineStartIn = at + between.lastIndexOf("\n") + 1;
    } else if (between.length > 0 && prev && needsSpace(prev, word)) out += " ";
    columns[columns.length - 1]!.push([out.length - lineStartOut, token.start - lineStartIn]);
    out += word;
    // A token can span lines (a template, a string with a line continuation).
    const inner = word.lastIndexOf("\n");
    if (inner >= 0) {
      let count = 0;
      for (let i = word.indexOf("\n"); i >= 0; i = word.indexOf("\n", i + 1)) count++;
      for (let i = 0; i < count; i++) columns.push([]);
      lineStartOut = out.length - (word.length - inner - 1);
      lineStartIn = token.start + inner + 1;
      columns[columns.length - 1]!.push([0, 0]);
    }
    at = token.end;
    prev = word;
  }
  const rest = text.slice(at);
  for (let i = rest.indexOf("\n"); i >= 0; i = rest.indexOf("\n", i + 1)) {
    out += "\n";
    columns.push([]);
  }
  check(text, tokens, out, name);
  return { code: out, columns };
}

function lineOf(text: string): (offset: number) => number {
  const starts = [0];
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
  return (offset) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid]! <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
}

function check(text: string, before: Token[], out: string, name: string): void {
  const after = tokensOf(out);
  if (before.length !== after.length) throw new Error(`${name}: compacting changed the token count (${before.length} → ${after.length})`);
  const lineBefore = lineOf(text);
  const lineAfter = lineOf(out);
  for (let i = 0; i < before.length; i++) {
    const a = before[i]!;
    const b = after[i]!;
    if (a.type !== b.type || a.end - a.start !== b.end - b.start || text.slice(a.start, a.end) !== out.slice(b.start, b.end) || lineBefore(a.start) !== lineAfter(b.start)) {
      throw new Error(`${name}:${lineBefore(a.start) + 1}: compacting changed a token (${JSON.stringify(text.slice(a.start, a.end))})`);
    }
  }
}

/** A compacted line's column (0-based) as the original line's. */
export function originalColumn(line: Array<[number, number]> | undefined, column: number): number {
  if (!line || line.length === 0) return column;
  let best = line[0]!;
  for (const pair of line) {
    if (pair[0] > column) break;
    best = pair;
  }
  return Math.max(0, best[1] + (column - best[0]));
}

/** UTF-8 length of `text`: what PsychoScript's program limit counts. */
export function utf8Bytes(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
      const d = text.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        n += 4;
        i++;
      } else n += 3;
    } else n += 3;
  }
  return n;
}