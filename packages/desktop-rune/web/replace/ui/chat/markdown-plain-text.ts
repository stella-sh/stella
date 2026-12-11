// The web build's ui/chat/markdown-plain-text.ts: uses the shared mdast parser once `<markdown>`
// has loaded it, with a zero-dependency fallback so chat boot doesn't pull micromark eagerly.
import { getLoadedMarkdownParser } from "../../../dom/markdown";
import { markdownInlineText } from "./markdown-inline-text";

type Node = { type: string; value?: string; children?: Node[]; spread?: boolean };

type Piece = { text: string } | { breaks: number };

const inline = (node: Node): string => {
  switch (node.type) {
    case "text":
    case "inlineCode":
      return node.value ?? "";
    case "break":
      return "\n";
    case "image":
    case "html":
    case "footnoteReference":
      return "";
    default:
      return (node.children ?? []).map(inline).join("");
  }
};

const TABLE_SEP = /^\s*\|?\s*:?-{1,}:?\s*(?:\|\s*:?-{1,}:?\s*)*\|?\s*$/;

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "");
  const cells: string[] = [];
  let cur = "";
  let inCode = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (ch === "\\" && trimmed[i + 1] === "|") {
      cur += "|";
      i++;
      continue;
    }
    if (ch === "`") inCode = !inCode;
    if (ch === "|" && !inCode) {
      cells.push(markdownInlineText(cur.trim()));
      cur = "";
      continue;
    }
    cur += ch;
  }
  cells.push(markdownInlineText(cur.trim()));
  return cells;
}

function isTableHeader(headerLine: string, sepLine: string | undefined): boolean {
  if (!sepLine || !headerLine.includes("|") || !sepLine.includes("-")) return false;
  if (!TABLE_SEP.test(sepLine)) return false;
  // Require at least one pipe in separator (or matching single-cell pipe header).
  return sepLine.includes("|") && splitTableRow(headerLine).length === splitTableRow(sepLine).length;
}

function fallbackPlainText(source: string): string {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const pieces: Piece[] = [];
  const pushBlock = (breaks: number, text?: string) => {
    pieces.push({ breaks });
    if (text !== undefined) pieces.push({ text });
    pieces.push({ breaks });
  };
  let i = 0;
  let paragraph: string[] = [];
  const flushParagraph = () => {
    if (!paragraph.length) return;
    pushBlock(2, markdownInlineText(paragraph.join("\n")));
    paragraph = [];
  };
  while (i < lines.length) {
    const line = lines[i]!;
    const fence = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fence) {
      flushParagraph();
      const marker = fence[1]![0]!.repeat(fence[1]!.length);
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !new RegExp(`^\\s*${marker}\\s*$`).test(lines[i]!)) {
        codeLines.push(lines[i]!);
        i++;
      }
      if (i < lines.length) i++;
      pushBlock(1, codeLines.join("\n"));
      continue;
    }
    if (!line.trim()) {
      flushParagraph();
      i++;
      continue;
    }
    if (/^\s*(?:[-*_]\s*){3,}$/.test(line)) {
      flushParagraph();
      pushBlock(1);
      i++;
      continue;
    }
    if (isTableHeader(line, lines[i + 1])) {
      flushParagraph();
      const rows: string[] = [splitTableRow(line).join("\t")];
      i += 2;
      while (i < lines.length && lines[i]!.trim() && lines[i]!.includes("|")) {
        rows.push(splitTableRow(lines[i]!).join("\t"));
        i++;
      }
      pushBlock(1, rows.join("\n"));
      continue;
    }
    const heading = /^\s{0,3}#{1,6}\s+(.*?)(?:\s+#+\s*)?$/.exec(line);
    if (heading) {
      flushParagraph();
      pushBlock(1, markdownInlineText(heading[1]!));
      i++;
      continue;
    }
    const list = /^\s*(?:[-+*]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.*)$/.exec(line);
    if (list) {
      flushParagraph();
      pushBlock(1, markdownInlineText(list[1]!));
      i++;
      continue;
    }
    const quote = /^\s*>\s?(.*)$/.exec(line);
    if (quote) {
      flushParagraph();
      pushBlock(2, markdownInlineText(quote[1]!));
      i++;
      continue;
    }
    paragraph.push(line);
    i++;
  }
  flushParagraph();
  let out = "";
  let pending = 0;
  for (const piece of pieces) {
    if ("breaks" in piece) {
      pending = Math.max(pending, piece.breaks);
      continue;
    }
    if (out && pending) out += "\n".repeat(pending);
    out += piece.text;
    pending = 0;
  }
  return out;
}

/**
 * The text a browser's `innerText` gives for chat Markdown as Streamdown draws it: paragraphs
 * apart by a blank line, other blocks by a line break, table cells by tabs, no Markdown syntax.
 */
export function markdownPlainText(source: string): string {
  const parseMarkdown = getLoadedMarkdownParser();
  if (!parseMarkdown) return fallbackPlainText(source);
  const pieces: Piece[] = [];
  const block = (breaks: number, text?: string) => {
    pieces.push({ breaks });
    if (text !== undefined) pieces.push({ text });
    pieces.push({ breaks });
  };
  const walk = (node: Node) => {
    switch (node.type) {
      case "paragraph":
        block(2, inline(node));
        return;
      case "heading":
        block(1, inline(node));
        return;
      case "code":
        block(1, node.value ?? "");
        return;
      case "thematicBreak":
        block(1);
        return;
      case "table":
        block(1, (node.children ?? []).map((row) => (row.children ?? []).map(inline).join("\t")).join("\n"));
        return;
      case "list":
        pieces.push({ breaks: 1 });
        for (const item of node.children ?? []) {
          pieces.push({ breaks: 1 });
          for (const child of item.children ?? []) {
            if (child.type === "paragraph" && !node.spread && !item.spread) pieces.push({ breaks: 1 }, { text: inline(child) }, { breaks: 1 });
            else walk(child);
          }
          pieces.push({ breaks: 1 });
        }
        pieces.push({ breaks: 1 });
        return;
      case "html":
        return;
      default:
        for (const child of node.children ?? []) walk(child);
    }
  };
  walk(parseMarkdown(source) as Node);
  let out = "";
  let pending = 0;
  for (const piece of pieces) {
    if ("breaks" in piece) {
      pending = Math.max(pending, piece.breaks);
      continue;
    }
    if (out && pending) out += "\n".repeat(pending);
    out += piece.text;
    pending = 0;
  }
  return out;
}
