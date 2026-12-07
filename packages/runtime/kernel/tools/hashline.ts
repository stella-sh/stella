import { normalizeToLF } from "./edit-diff.js";

const HASH_TAG_LENGTH = 3;
const HASH_SPACE = 36 ** HASH_TAG_LENGTH;
const BASE36 = "0123456789abcdefghijklmnopqrstuvwxyz";

export const hashLineTag = (line: string): string => {
  let hash = 0x811c9dc5;
  for (let index = 0; index < line.length; index++) {
    hash ^= line.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  const n = (hash >>> 0) % HASH_SPACE;
  const d0 = (n / 1296) | 0;
  const rem = n - d0 * 1296;
  const d1 = (rem / 36) | 0;
  const d2 = rem - d1 * 36;
  return BASE36[d0]! + BASE36[d1]! + BASE36[d2]!;
};

export interface HashLineAnchor {
  line: number;
  hash: string;
}

const ANCHOR_PATTERN = /^\s*(\d+)#([0-9a-z]+)\s*$/;

export const parseAnchor = (raw: unknown): HashLineAnchor => {
  const match = ANCHOR_PATTERN.exec(String(raw ?? ""));
  if (!match) {
    throw new Error(
      `Invalid anchor '${String(raw ?? "")}'. Anchors come from Read output and look like '123#a4f' (LINE#HASH).`,
    );
  }
  return { line: Number(match[1]), hash: match[2] };
};

const PAD_SPACES = ["", " ", "  ", "   ", "    ", "     "];

/**
 * Read rows for lines `startLine..endLine-1` (0-based) of a `totalLines`-line file, given just those
 * lines: `rawWindow[i]` (hashed) and `displayWindow[i]` (shown) are line `startLine + i`.
 */
export const formatHashLineWindow = (
  totalLines: number,
  startLine: number,
  endLine: number,
  rawWindow: readonly string[],
  displayWindow: readonly string[],
): { header: string; body: string } => {
  const count = Math.max(0, endLine - startLine);

  const rows = new Array<string>(count);
  for (let index = startLine; index < endLine; index++) {
    const lineNumber = index + 1;
    const tag = hashLineTag(rawWindow[index - startLine] ?? "");
    const display = displayWindow[index - startLine] ?? "";
    const truncated =
      display.length > 2000 ? `${display.slice(0, 2000)}...` : display;
    const numStr = String(lineNumber);
    const pad = numStr.length < 6 ? PAD_SPACES[6 - numStr.length]! : "";
    rows[index - startLine] = `${pad}${numStr}#${tag}\t${truncated}`;
  }

  return {
    header:
      `File has ${totalLines} lines. Showing ${startLine + 1}-${endLine}. ` +
      `Each line is prefixed with a LINE#HASH anchor usable with Edit's anchor parameters.`,
    body: rows.join("\n"),
  };
};

export const formatWithHashLines = (
  rawLines: string[],
  displayLines: string[],
  offset = 1,
  limit = 2000,
): { header: string; body: string } => {
  const startLine = Math.max(0, offset - 1);
  const endLine = Math.min(rawLines.length, startLine + limit);
  const rawWindow: string[] = [];
  const displayWindow: string[] = [];
  for (let index = startLine; index < endLine; index++) {
    rawWindow.push(rawLines[index] ?? "");
    displayWindow.push(displayLines[index] ?? "");
  }
  return formatHashLineWindow(
    rawLines.length,
    startLine,
    endLine,
    rawWindow,
    displayWindow,
  );
};
export const resolveAnchor = (
  lines: string[],
  anchor: HashLineAnchor,
): number => {
  const hintIndex = anchor.line - 1;
  if (
    hintIndex >= 0 &&
    hintIndex < lines.length &&
    hashLineTag(lines[hintIndex] ?? "") === anchor.hash
  ) {
    return hintIndex;
  }

  let best = -1;
  for (let index = 0; index < lines.length; index++) {
    if (hashLineTag(lines[index] ?? "") !== anchor.hash) continue;
    if (best === -1 || Math.abs(index - hintIndex) < Math.abs(best - hintIndex)) {
      best = index;
    }
  }
  if (best !== -1) {
    return best;
  }

  const context: string[] = [];
  for (
    let index = Math.max(0, hintIndex - 2);
    index < Math.min(lines.length, hintIndex + 3);
    index++
  ) {
    const line = lines[index] ?? "";
    const snippet = line.length > 100 ? `${line.slice(0, 100)}...` : line;
    context.push(`${index + 1}#${hashLineTag(line)}\t${snippet}`);
  }
  throw new Error(
    `Anchor ${anchor.line}#${anchor.hash} does not match the current file — the content changed since it was read.\n` +
      (context.length > 0
        ? `Current lines near ${anchor.line}:\n${context.join("\n")}\n`
        : "") +
      `Re-read the file and retry with fresh anchors.`,
  );
};

export const stripHashLinePrefixes = (text: string): string => {
  const lines = text.split("\n");
  const prefixed = /^\s*\d+(#[0-9a-z]+)?\t/;
  const meaningful = lines.filter((line) => line.trim().length > 0);
  if (meaningful.length === 0 || !meaningful.every((line) => prefixed.test(line))) {
    return text;
  }
  return lines.map((line) => line.replace(prefixed, "")).join("\n");
};

export interface AnchoredEdit {
  anchor: HashLineAnchor;
  endAnchor?: HashLineAnchor;
  newText: string;
  insertAfter?: boolean;
}

export interface AnchoredEditResult {
  content: string;
  startLine: number;
  endLine: number;
  linesRemoved: number;
  linesAdded: number;
}

export const applyAnchoredEdit = (
  content: string,
  edit: AnchoredEdit,
): AnchoredEditResult => {
  const lines = content.split("\n");
  const startIndex = resolveAnchor(lines, edit.anchor);
  const endIndex = edit.endAnchor
    ? resolveAnchor(lines, edit.endAnchor)
    : startIndex;
  if (endIndex < startIndex) {
    throw new Error(
      `end_anchor (line ${endIndex + 1}) resolves before anchor (line ${startIndex + 1}). ` +
        `The range must run top to bottom; re-read the file if lines moved.`,
    );
  }

  const newText = normalizeToLF(stripHashLinePrefixes(edit.newText));
  const replacementLines =
    newText === "" && !edit.insertAfter ? [] : newText.split("\n");

  const next = [...lines];
  if (edit.insertAfter) {
    next.splice(startIndex + 1, 0, ...replacementLines);
    return {
      content: next.join("\n"),
      startLine: startIndex + 1,
      endLine: startIndex + 1,
      linesRemoved: 0,
      linesAdded: replacementLines.length,
    };
  }

  const removed = endIndex - startIndex + 1;
  next.splice(startIndex, removed, ...replacementLines);
  return {
    content: next.join("\n"),
    startLine: startIndex + 1,
    endLine: endIndex + 1,
    linesRemoved: removed,
    linesAdded: replacementLines.length,
  };
};
