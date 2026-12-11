// A Markdown file as the file viewer draws it: cut into chunks at top-level block boundaries, so
// the engine builds only the chunks near the viewport (a `<list>` row each), with every in-page
// anchor (`<a id>`, `name`, a heading's GitHub slug or `{#id}`) mapped to the chunk it starts.

export type MarkdownBlockKind = "para" | "heading1" | "heading2" | "heading3" | "heading4" | "list" | "code" | "quote" | "rule" | "table" | "none";

export type MarkdownChunk = {
  text: string;
  /** The length of the chunk's own source, without the reference definitions it borrows. */
  size: number;
  hasTable: boolean;
  /** The first and last blocks drawn, for the space between this chunk and its neighbours. */
  first: MarkdownBlockKind;
  last: MarkdownBlockKind;
};

export type MarkdownDocument = {
  chunks: MarkdownChunk[];
  /** Anchor id → chunk index. */
  anchors: Map<string, number>;
};

/** A chunk this long or longer ends at the next top-level block boundary. */
const CHUNK_TARGET = 6_000;
/** Past this, a chunk ends between the items of a list or the rows of a table too. */
const CHUNK_MAX = 48_000;

const ATX = /^[ ]{0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
const FENCE_OPEN = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_OPEN_IN_LIST = /^[ \t]*(`{3,}|~{3,})(.*)$/;
const LIST_ITEM = /^[ ]{0,3}(?:[-+*]|(\d{1,9})([.)]))(?:[ \t]|$)/;
const NESTED_LIST_ITEM = /^[ \t]*(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)/;
const HR_LINE = /^[ ]{0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const SETEXT = /^[ ]{0,3}(?:=+|-+)[ \t]*$/;
const TABLE_DELIMITER = /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
const LINK_DEF = /^[ ]{0,3}\[((?!\^)[^\]]+)\]:[ \t]*\S/;
const LINK_LABEL = /\[([^\]\n]+)\]/g;
const HTML_ID = /<[A-Za-z][^>]*?\s(?:id|name)\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>"']+))/g;
const CODE_SPAN = /(`+)[^`]*?\1/g;
/** A line of nothing but HTML tags (an `<a id="x"></a>` anchor): the engine draws none of it. */
const TAGS_ONLY = /^[ ]{0,3}(?:<\/?[A-Za-z][^>]*>[ \t]*)+$/;
const HEADING_ID = /[ \t]*\{#([^}\s]+)\}[ \t]*$/;
/** CommonMark HTML blocks 1–5: they run to their end marker, blank lines and all. */
const HTML_RAW_OPEN = /^[ ]{0,3}<(pre|script|style|textarea)(?:[\s>]|$)/i;
const HTML_SPECIAL_OPEN: [RegExp, string][] = [
  [/^[ ]{0,3}<!--/, "-->"],
  [/^[ ]{0,3}<\?/, "?>"],
  [/^[ ]{0,3}<![A-Za-z]/, ">"],
  [/^[ ]{0,3}<!\[CDATA\[/, "]]>"],
];
/** CommonMark HTML blocks 6–7: they run to the next blank line. */
const HTML_BLOCK_OPEN = /^[ ]{0,3}<\/?[A-Za-z][A-Za-z0-9-]*(?:[\s/>]|$)/;

const normalizeLabel = (label: string) => label.trim().replace(/\s+/g, " ").toLowerCase();

/** GitHub's heading slug: the heading's text, lower-cased, punctuation dropped, spaces as dashes. */
export const headingSlug = (heading: string): string =>
  heading
    .replace(HEADING_ID, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/[`*~]|(?<![\p{L}\p{N}])_+|_+(?![\p{L}\p{N}])/gu, "")
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, "")
    .replace(/ /g, "-");

const headingKind = (level: number): MarkdownBlockKind => `heading${Math.min(level, 4)}` as MarkdownBlockKind;

/** Splits a Markdown document into chunks the engine lays out one by one, and indexes its anchors. */
export function splitMarkdownDocument(source: string): MarkdownDocument {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const chunks: MarkdownChunk[] = [];
  const anchors = new Map<string, number>();
  const usedSlugs = new Set<string>();
  const defs = new Map<string, string>();

  let current: string[] = [];
  let currentLength = 0;
  let hasContent = false;
  let hasTable = false;
  let first = "none" as MarkdownBlockKind;
  let last = "none" as MarkdownBlockKind;
  let blocks = 0;

  let fenceChar = "";
  let fenceLen = 0;
  let fenceInList = false;
  /** The end marker of an open HTML block of kind 1–5, or "" (kind 6–7 runs to a blank line: `htmlToBlank`). */
  let htmlEnd = "";
  let htmlToBlank = false;
  let inList = false;
  let listOrdinal = 0;
  let tableHeader: string[] | null = null;
  let tableLines = 0;
  let prevBlank = true;
  let prevParagraph = false;
  let prevDef = false;

  const addAnchor = (id: string) => {
    if (id && !anchors.has(id)) anchors.set(id, chunks.length);
  };
  const addSlug = (heading: string) => {
    const explicit = HEADING_ID.exec(heading)?.[1];
    if (explicit) addAnchor(explicit);
    const base = headingSlug(heading);
    if (!base) return;
    let slug = base;
    for (let n = 1; usedSlugs.has(slug); n++) slug = `${base}-${n}`;
    usedSlugs.add(slug);
    addAnchor(slug);
  };
  const block = (kind: MarkdownBlockKind) => {
    if (first === "none") first = kind;
    last = kind;
    blocks += 1;
    hasContent = true;
  };
  const push = (line: string) => {
    current.push(line);
    currentLength += line.length + 1;
  };
  const flush = () => {
    if (!hasContent) return;
    const text = current.join("\n");
    chunks.push({ text, size: text.length, hasTable, first, last });
    current = [];
    currentLength = 0;
    hasContent = false;
    hasTable = false;
    first = "none";
    last = "none";
    blocks = 0;
  };

  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]!;

    if (fenceChar) {
      const trimmed = line.replace(fenceInList ? /^[ \t]*/ : /^[ ]{0,3}/, "").replace(/[ \t]+$/, "");
      if (trimmed.length >= fenceLen && [...trimmed].every((c) => c === fenceChar)) fenceChar = "";
      push(line);
      continue;
    }
    if (htmlEnd) {
      if (htmlEnd.startsWith("</") ? line.toLowerCase().includes(htmlEnd) : line.includes(htmlEnd)) htmlEnd = "";
      push(line);
      continue;
    }

    const blank = /^[ \t]*$/.test(line);
    if (blank) {
      prevBlank = true;
      prevParagraph = false;
      prevDef = false;
      htmlToBlank = false;
      tableHeader = null;
      push(line);
      continue;
    }

    const indented = /^[ \t]/.test(line);
    const atx = ATX.exec(line);
    const tagsOnly = !atx && TAGS_ONLY.test(line);
    const rule = !atx && HR_LINE.test(line);
    const item = !atx && !rule ? LIST_ITEM.exec(line) : null;
    const listItem = Boolean(item) || (!atx && !rule && inList && NESTED_LIST_ITEM.test(line));
    const afterBlank = prevBlank;
    const startsTopLevel = afterBlank && !indented;
    const paragraphStart = startsTopLevel && !atx && !rule && !item && !tagsOnly && !/^[ ]{0,3}[<>|]/.test(line);
    const setextNext = paragraphStart && SETEXT.test(lines[i + 1] ?? "");

    // A new chunk starts before a heading or an anchor line (once the chunk has drawn something), or at a
    // top-level boundary once the chunk is long: never inside a fence, an HTML block or a paragraph, nor
    // inside a list or a table unless they alone run past CHUNK_MAX.
    if (hasContent && !htmlToBlank) {
      const anchorLine = tagsOnly && /\s(?:id|name)\s*=/.test(line);
      const headingStart = (Boolean(atx) && !indented) || setextNext;
      const topLevel = startsTopLevel && !(inList && item);
      const listSplit = inList && item !== null && !indented && currentLength >= CHUNK_MAX;
      if (headingStart || (startsTopLevel && anchorLine) || (topLevel && currentLength >= CHUNK_TARGET) || listSplit) {
        flush();
        if (listSplit && item?.[1]) line = line.replace(item[1], String(listOrdinal + 1));
        if (listSplit) block("list");
      } else if (tableHeader && tableLines >= 2 && currentLength >= CHUNK_MAX) {
        // A table this long goes on in the next chunk under its own header.
        flush();
        for (const header of tableHeader) push(header);
        block("table");
        hasTable = true;
      }
    }

    if (item?.[1] && !indented) listOrdinal = inList ? listOrdinal + 1 : Number(item[1]);
    if (listItem) inList = true;
    else if (afterBlank && !indented) inList = false;

    const def: RegExpExecArray | null = !inList && (!prevParagraph || prevDef) ? LINK_DEF.exec(line) : null;
    if (def) {
      const label = normalizeLabel(def[1]!);
      if (!defs.has(label)) defs.set(label, line);
    }

    for (const match of line.replace(CODE_SPAN, "").matchAll(HTML_ID)) addAnchor(match[1] ?? match[2] ?? match[3] ?? "");

    const fence = (inList && !listItem ? FENCE_OPEN_IN_LIST : FENCE_OPEN).exec(line);
    const special = HTML_SPECIAL_OPEN.find(([open]) => open.test(line));
    if (def) {
      prevParagraph = false;
    } else if (fence && !(fence[1]![0] === "`" && fence[2]!.includes("`"))) {
      fenceChar = fence[1]![0]!;
      fenceLen = fence[1]!.length;
      fenceInList = inList;
      block(inList ? "list" : "code");
      prevParagraph = false;
    } else if (!prevParagraph && (special || HTML_RAW_OPEN.test(line))) {
      const end = special ? special[1] : `</${HTML_RAW_OPEN.exec(line)![1]!.toLowerCase()}>`;
      if (!(special ? line.replace(special[0], "").includes(end) : line.toLowerCase().includes(end))) htmlEnd = end;
      if (!tagsOnly) block(inList ? "list" : "para");
      prevParagraph = false;
    } else if (tableHeader) {
      // A row of the table above.
      tableLines += 1;
    } else if (atx) {
      addSlug(atx[2] ?? "");
      block(headingKind(atx[1]!.length));
      prevParagraph = false;
    } else if (prevParagraph && SETEXT.test(line) && !inList) {
      // The paragraph line above was a heading's text.
      addSlug(lines[i - 1]!);
      last = line.trim()[0] === "=" ? "heading1" : "heading2";
      if (blocks === 1) first = last;
      prevParagraph = false;
    } else if (rule) {
      block("rule");
      prevParagraph = false;
    } else if (!prevParagraph && HTML_BLOCK_OPEN.test(line)) {
      htmlToBlank = true;
      if (!tagsOnly) block(inList ? "list" : "para");
    } else if (afterBlank || !prevParagraph) {
      if (inList) block("list");
      else if (/^[ ]{0,3}>/.test(line)) block("quote");
      else if (indented) block("code");
      else if (line.includes("|") && TABLE_DELIMITER.test(lines[i + 1] ?? "")) {
        block("table");
        hasTable = true;
        tableHeader = [line, lines[i + 1]!];
        tableLines = 1;
      } else block("para");
      prevParagraph = !tableHeader && !/^[ ]{0,3}>/.test(line) && !(indented && !inList);
    } else if (!inList && line.includes("|") && TABLE_DELIMITER.test(lines[i + 1] ?? "")) {
      // A table right under a paragraph line still starts its own block.
      block("table");
      hasTable = true;
      tableHeader = [line, lines[i + 1]!];
      tableLines = 1;
      prevParagraph = false;
    }

    if (!tagsOnly) hasContent = true;
    if (first === "none" && hasContent) first = last === "none" ? "para" : last;
    prevDef = Boolean(def);
    prevBlank = false;
    push(line);
  }
  flush();

  // Each chunk gets the reference definitions its own links use, wherever in the document they are.
  if (defs.size > 0 && chunks.length > 1) {
    for (const chunk of chunks) {
      const used = new Set<string>();
      for (const match of chunk.text.matchAll(LINK_LABEL)) {
        const line = defs.get(normalizeLabel(match[1]!));
        if (line && !chunk.text.includes(line)) used.add(line);
      }
      if (used.size > 0) chunk.text += `\n\n${[...used].join("\n")}\n`;
    }
  }
  return { chunks, anchors };
}

/** The chunk an in-page link (`#id`, as written) jumps to, or null. */
export function anchorChunk(doc: MarkdownDocument, fragment: string): number | null {
  let id = fragment.startsWith("#") ? fragment.slice(1) : fragment;
  try {
    id = decodeURIComponent(id);
  } catch {}
  return doc.anchors.get(id) ?? doc.anchors.get(id.toLowerCase()) ?? null;
}