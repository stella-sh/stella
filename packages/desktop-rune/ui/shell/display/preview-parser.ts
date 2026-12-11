import {
  parseDelimitedRows,
  rowsForDelimitedPreview,
} from "./parse-delimited-rows";
import type { DiffLine } from "./parse-diff-preview";
import { splitMarkdownDocument, type MarkdownDocument } from "./markdown-document";

export const DIFF_PREVIEW_MAX_BYTES = 2 * 1024 * 1024;
export const DIFF_PREVIEW_MAX_LINES = 10_000;
export const PREVIEW_MAX_LINE_CHARS = 2_000;
export const MARKDOWN_PREVIEW_MAX_BYTES = 512 * 1024;
export type PreviewRequest =
  | {
      kind: "table";
      bytes: Uint8Array;
      delimiter: "," | "\t";
      truncated: boolean;
    }
  | {
      kind: "diff";
      bytes?: Uint8Array;
      patch?: string;
      filePath: string;
      truncated: boolean;
    }
  | {
      kind: "markdown";
      bytes: Uint8Array;
      truncated: boolean;
    };
export type PreviewResult = {
  rows: string[][];
  lines: (DiffLine | { kind: "header"; text: string })[];
  text?: string;
  /** A Markdown file's chunks and anchors, as the viewer draws it. */
  document?: MarkdownDocument;
  limited: boolean;
};

const utf8Decoder = new TextDecoder();

export function parsePreview(request: PreviewRequest): PreviewResult {
  if (request.kind === "table") {
    const parsed = parseDelimitedRows(
      utf8Decoder.decode(request.bytes),
      request.delimiter,
    );
    let limited =
      request.truncated || parsed.hitLimit || !!parsed.columnsTruncated;
    const rawRows = rowsForDelimitedPreview(parsed, request.truncated);
    const rows = new Array<string[]>(rawRows.length);
    for (let r = 0; r < rawRows.length; r += 1) {
      const row = rawRows[r]!;
      let copied: string[] | null = null;
      for (let c = 0; c < row.length; c += 1) {
        const cell = row[c]!;
        if (cell.length > PREVIEW_MAX_LINE_CHARS) {
          limited = true;
          if (!copied) copied = row.slice();
          copied[c] = cell.slice(0, PREVIEW_MAX_LINE_CHARS) + "…";
        }
      }
      rows[r] = copied ?? row;
    }
    return { rows, lines: [], limited };
  }
  if (request.kind === "markdown") {
    let text = utf8Decoder.decode(request.bytes);
    const lastNewline = request.truncated ? text.lastIndexOf("\n") : -1;
    if (lastNewline > 0) text = text.slice(0, lastNewline);
    const empty = text.trim().length === 0;
    return {
      rows: [],
      lines: [],
      text: empty ? "" : text,
      ...(empty ? {} : { document: splitMarkdownDocument(text) }),
      limited: request.truncated,
    };
  }

  const isPatch = request.patch !== undefined;
  let rawText: string;
  let limited: boolean;
  if (isPatch) {
    rawText = request.patch!;
    limited = request.truncated || rawText.length > DIFF_PREVIEW_MAX_BYTES;
    if (rawText.length > DIFF_PREVIEW_MAX_BYTES) {
      rawText = rawText.slice(0, DIFF_PREVIEW_MAX_BYTES);
    }
  } else {
    const bytes = request.bytes;
    if (bytes && bytes.byteLength > DIFF_PREVIEW_MAX_BYTES) {
      rawText = utf8Decoder.decode(bytes.subarray(0, DIFF_PREVIEW_MAX_BYTES));
      limited = true;
    } else {
      rawText = bytes ? utf8Decoder.decode(bytes) : "";
      limited = request.truncated || rawText.length > DIFF_PREVIEW_MAX_BYTES;
      if (rawText.length > DIFF_PREVIEW_MAX_BYTES) {
        rawText = rawText.slice(0, DIFF_PREVIEW_MAX_BYTES);
      }
    }
  }

  let endPos = rawText.length;
  if (limited) {
    const lastNl = rawText.lastIndexOf("\n");
    endPos = lastNl > 0 ? lastNl : 0;
  }

  // Single-pass line scan with inline line-count & line-length capping (avoids split -> map -> join -> replace -> split).
  if (!isPatch) {
    const lines: PreviewResult["lines"] = [{ kind: "header", text: request.filePath }];
    let pos = 0;
    let lineCount = 0;
    while (true) {
      if (lineCount >= DIFF_PREVIEW_MAX_LINES) {
        limited = true;
        break;
      }
      const nl = rawText.indexOf("\n", pos);
      const lineEnd = nl === -1 || nl >= endPos ? endPos : nl;
      let line = rawText.slice(pos, lineEnd);
      if (line.length > PREVIEW_MAX_LINE_CHARS) {
        limited = true;
        line = line.slice(0, PREVIEW_MAX_LINE_CHARS) + "…";
      }
      lines.push({ kind: "add", text: line });
      lineCount += 1;
      if (nl === -1 || nl >= endPos) break;
      pos = nl + 1;
    }
    return { rows: [], lines, limited };
  }

  // Patch mode: single-pass line scan feeding apply-patch section structure directly.
  const sections: { title: string; lines: DiffLine[] }[] = [];
  let current: { title: string; lines: DiffLine[] } | null = null;
  const ensure = (title: string) => {
    if (!current || current.title !== title) {
      current = { title, lines: [] };
      sections.push(current);
    }
    return current;
  };

  let pos = 0;
  let lineCount = 0;
  while (true) {
    if (lineCount >= DIFF_PREVIEW_MAX_LINES) {
      limited = true;
      break;
    }
    const nl = rawText.indexOf("\n", pos);
    const lineEnd = nl === -1 || nl >= endPos ? endPos : nl;
    let rawLine = rawText.slice(pos, lineEnd);
    if (rawLine.length > PREVIEW_MAX_LINE_CHARS) {
      limited = true;
      rawLine = rawLine.slice(0, PREVIEW_MAX_LINE_CHARS) + "…";
    }
    if (rawLine.endsWith("\r")) {
      rawLine = rawLine.slice(0, -1);
    }
    lineCount += 1;

    if (rawLine.startsWith("*** Add File: ")) {
      ensure(rawLine.slice("*** Add File: ".length));
    } else if (rawLine.startsWith("*** Update File: ")) {
      ensure(rawLine.slice("*** Update File: ".length));
    } else if (rawLine.startsWith("*** Delete File: ")) {
      ensure(rawLine.slice("*** Delete File: ".length));
    } else if (current) {
      const section: { title: string; lines: DiffLine[] } = current;
      if (rawLine.startsWith("@@") || rawLine.startsWith("*** Move to: ")) {
        section.lines.push({ kind: "meta", text: rawLine });
      } else if (rawLine.startsWith("+")) {
        section.lines.push({ kind: "add", text: rawLine.slice(1) });
      } else if (rawLine.startsWith("-")) {
        section.lines.push({ kind: "delete", text: rawLine.slice(1) });
      } else if (rawLine.startsWith(" ")) {
        section.lines.push({ kind: "context", text: rawLine.slice(1) });
      }
    }

    if (nl === -1 || nl >= endPos) break;
    pos = nl + 1;
  }

  const lines: PreviewResult["lines"] = [];
  for (const section of sections) {
    if (section.lines.length === 0) continue;
    lines.push({ kind: "header", text: section.title });
    for (let i = 0; i < section.lines.length; i += 1) {
      lines.push(section.lines[i]!);
    }
  }
  return { rows: [], lines, limited };
}
