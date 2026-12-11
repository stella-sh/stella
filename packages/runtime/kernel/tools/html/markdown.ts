import { parseHtml, type HtmlElement, type HtmlNode } from "./parser.js";

const setOf = (...names: string[]) => new Set(names);

const REMOVED_ELEMENTS = setOf(
  "head",
  "script",
  "style",
  "template",
  "noscript",
  "svg",
  "canvas",
  "title",
  "nav",
  "aside",
  "footer",
  "button",
  "select",
  "input",
  "iframe",
  "object",
  "embed",
  "video",
  "audio",
  "map",
);
const BOILERPLATE_ROLES = setOf("navigation", "contentinfo", "complementary");
const HIDDEN_STYLE = /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\s*(?:!important\s*)?(?:;|$)/i;

const BLOCK_ELEMENTS = setOf(
  "address",
  "article",
  "aside",
  "blockquote",
  "body",
  "caption",
  "center",
  "dd",
  "details",
  "dialog",
  "dir",
  "div",
  "dl",
  "dt",
  "fieldset",
  "figcaption",
  "figure",
  "footer",
  "form",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hgroup",
  "hr",
  "html",
  "legend",
  "li",
  "listing",
  "main",
  "menu",
  "nav",
  "ol",
  "p",
  "plaintext",
  "pre",
  "search",
  "section",
  "summary",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "tr",
  "ul",
  "xmp",
);
const CODE_BLOCK_ELEMENTS = setOf("pre", "listing", "xmp", "plaintext");
const LIST_ELEMENTS = setOf("ul", "ol", "menu", "dir");
const INLINE_CODE_ELEMENTS = setOf("code", "kbd", "samp", "tt");
const STRONG_ELEMENTS = setOf("strong", "b");
const EMPHASIS_ELEMENTS = setOf("em", "i");
const STRIKE_ELEMENTS = setOf("del", "s", "strike");
const LINK_CARD_BLOCKERS = setOf(
  "table",
  "pre",
  "ul",
  "ol",
  "li",
  "blockquote",
  "dl",
);
const LAYOUT_CELL_BLOCKERS = setOf("table", "h1", "h2", "h3", "h4", "h5", "h6");
const MAX_LINK_CARD_TEXT = 400;
const PERMALINK_MARKER = /^\s*[#¶§🔗]\s*$/u;
const MAX_TABLE_SPAN = 64;

type LinePrefix = { first: string; rest: string; used: boolean };

class MarkdownWriter {
  private readonly parts: string[] = [];
  private started = false;
  private blank = false;
  private locked = false;
  private readonly prefixes: LinePrefix[] = [];

  pushPrefix(first: string, rest: string, used = false) {
    this.prefixes.push({ first, rest, used });
  }

  popPrefix() {
    this.prefixes.pop();
  }

  paragraphBreak() {
    if (!this.locked) this.blank = true;
  }

  holdBreaks() {
    this.locked = true;
  }

  tight() {
    this.locked = false;
    this.blank = false;
  }

  line(text: string) {
    if (this.prefixes.length === 0) {
      if (this.started) {
        this.parts.push(this.blank ? "\n\n" : "\n");
      }
      this.parts.push(text);
      this.started = true;
      this.blank = false;
      this.locked = false;
      return;
    }
    if (this.started) {
      this.parts.push(this.blank ? `\n${this.blankPrefix()}\n` : "\n");
    }
    let prefix = "";
    for (const entry of this.prefixes) {
      prefix += entry.used ? entry.rest : entry.first;
      entry.used = true;
    }
    this.parts.push(text ? prefix + text : prefix.trimEnd());
    this.started = true;
    this.blank = false;
    this.locked = false;
  }

  toString() {
    return this.parts.join("");
  }

  private blankPrefix() {
    let prefix = "";
    for (const entry of this.prefixes) {
      if (!entry.used) break;
      prefix += entry.rest;
    }
    return prefix.trimEnd();
  }
}

const INLINE_ROOT = 0;
const INLINE_STRONG = 1;
const INLINE_EMPHASIS = 2;
const INLINE_STRIKE = 4;
const INLINE_LINK = 8;
const INLINE_FLAT = 16;
type InlineFlags = number;

const WHITESPACE_RUN = /[\t\n\f\r  ]+/g;
const collapseWhitespace = (text: string): string => {
  const len = text.length;
  let prevSpace = false;
  for (let i = 0; i < len; i++) {
    const code = text.charCodeAt(i);
    if (code === 32) {
      if (prevSpace) return text.replace(WHITESPACE_RUN, " ");
      prevSpace = true;
    } else if (code === 9 || code === 10 || code === 12 || code === 13 || code === 160) {
      return text.replace(WHITESPACE_RUN, " ");
    } else {
      prevSpace = false;
    }
  }
  return text;
};
const WORD_CHARACTER = /[\p{L}\p{N}]/u;

const isWordCharAt = (text: string, index: number): boolean => {
  if (index < 0 || index >= text.length) return false;
  const code = text.charCodeAt(index);
  if (code < 0x80) {
    return (
      (code >= 48 && code <= 57) ||
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122)
    );
  }
  return WORD_CHARACTER.test(text[index]!);
};

const escapeText = (text: string): string => {
  let hasSpecial = false;
  let hasUnderscore = false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 92 || code === 96 || code === 42 || code === 91 || code === 93) {
      hasSpecial = true;
    } else if (code === 95) {
      hasUnderscore = true;
    }
  }
  if (!hasSpecial && !hasUnderscore) return text;
  let escaped = hasSpecial ? text.replace(/[\\`*[\]]/g, "\\$&") : text;
  if (hasUnderscore) {
    let out = "";
    let last = 0;
    for (let i = 0; i < escaped.length; i++) {
      if (escaped.charCodeAt(i) !== 95) continue;
      if (isWordCharAt(escaped, i - 1) && isWordCharAt(escaped, i + 1)) continue;
      out += escaped.slice(last, i) + "\\_";
      last = i + 1;
    }
    if (last > 0) escaped = out + escaped.slice(last);
  }
  return escaped;
};

const escapeLineStart = (line: string): string => {
  if (line.length === 0) return line;
  const first = line.charCodeAt(0);
  if (first === 45 || first === 43) {
    return line
      .replace(/^([-+])(?= |$)/, "\\$1")
      .replace(/^(-+\s*$)/, "\\$1");
  }
  if (first === 35) {
    return line.replace(/^(#{1,6})(?= |$)/, "\\$1");
  }
  if (first >= 48 && first <= 57) {
    return line.replace(/^(\d+)([.)])(?= |$)/, "$1\\$2");
  }
  if (first === 62 || first === 126 || first === 61) {
    return line.replace(/^(>|~~~|=+\s*$)/, "\\$1");
  }
  return line;
};

const escapeUrl = (url: string) =>
  url.trim().replace(/\s/g, (space) => (space === " " ? "%20" : "")).replace(/[()]/g, "\\$&");

const splitFlanking = (content: string) => {
  const len = content.length;
  if (len === 0) return { leading: "", inner: "", trailing: "" };
  const trimmedStart = content.trimStart();
  const leadingLen = len - trimmedStart.length;
  if (trimmedStart.length === 0) {
    return { leading: content, inner: "", trailing: "" };
  }
  const inner = trimmedStart.trimEnd();
  const trailingLen = trimmedStart.length - inner.length;
  return {
    leading: leadingLen > 0 ? content.slice(0, leadingLen) : "",
    inner,
    trailing: trailingLen > 0 ? content.slice(len - trailingLen) : "",
  };
};

const wrapInline = (content: string, delimiter: string) => {
  const { leading, inner, trailing } = splitFlanking(content);
  if (!inner) return leading || trailing ? " " : "";
  return `${leading}${delimiter}${inner}${delimiter}${trailing}`;
};

const longestRun = (text: string, character: string): number => {
  const target = character.charCodeAt(0);
  let longest = 0;
  let run = 0;
  for (let i = 0; i < text.length; i++) {
    run = text.charCodeAt(i) === target ? run + 1 : 0;
    if (run > longest) longest = run;
  }
  return longest;
};

const codeSpan = (raw: string): string => {
  const { leading, inner, trailing } = splitFlanking(collapseWhitespace(raw));
  if (!inner) return leading || trailing ? " " : "";
  const fence = "`".repeat(longestRun(inner, "`") + 1);
  const padding = inner.startsWith("`") || inner.endsWith("`") ? " " : "";
  return `${leading ? " " : ""}${fence}${padding}${inner}${padding}${fence}${trailing ? " " : ""}`;
};

const attribute = (element: HtmlElement, name: string) =>
  element.attributes.get(name);

const isMarkdownRemoved = (element: HtmlElement): boolean => {
  if (REMOVED_ELEMENTS.has(element.tag)) return true;
  if (element.namespace !== "html") return false;
  const attributes = element.attributes;
  if (attributes.size === 0) return false;
  if (attributes.has("hidden")) return true;
  if (attributes.get("aria-hidden")?.trim().toLowerCase() === "true") return true;
  if (element.tag === "a" && attributes.has("hreflang") && attributes.has("lang")) {
    return true;
  }
  const role = attributes.get("role");
  if (role && BOILERPLATE_ROLES.has(role.trim().toLowerCase())) return true;
  const style = attributes.get("style");
  return style !== undefined && HIDDEN_STYLE.test(style);
};

const textContent = (node: HtmlNode, lineBreaks: boolean): string => {
  if (node.type === "text") return node.value;
  if (lineBreaks && node.tag === "br") return "\n";
  if (isMarkdownRemoved(node)) return "";
  let text = "";
  for (const child of node.children) text += textContent(child, lineBreaks);
  return text;
};

const codeChildren = (pre: HtmlElement): HtmlElement[] =>
  pre.children.filter(
    (child): child is HtmlElement => child.type === "element" && child.tag === "code",
  );

const CODE_LANGUAGE_CLASS =
  /(?:^|\s)(?:language|lang|highlight-source|highlight)-([\w#+.-]+)/;
const CODE_LANGUAGE_BRUSH = /\bbrush:\s*([\w#+.-]+)/;
const LANGUAGE_ATTRIBUTE_DEPTH = 6;

const explicitLanguage = (element: HtmlElement): string | undefined => {
  const value = (
    attribute(element, "data-language") ??
    attribute(element, "data-lang") ??
    (element.tag === "code" || element.tag === "pre" ? attribute(element, "language") : undefined)
  )?.trim();
  return value && /^[\w#+.-]+$/.test(value) ? value : undefined;
};

const classLanguage = (element: HtmlElement): string | undefined => {
  const className = attribute(element, "class");
  if (!className) return undefined;
  return (CODE_LANGUAGE_CLASS.exec(className) ?? CODE_LANGUAGE_BRUSH.exec(className))?.[1];
};

const codeLanguage = (pre: HtmlElement, code: HtmlElement | undefined): string => {
  const near = code ? [code, pre] : [pre];
  if (pre.parent) near.push(pre.parent);
  for (const source of near) {
    const language = explicitLanguage(source) ?? classLanguage(source);
    if (language) return language;
  }
  let ancestor = pre.parent?.parent ?? null;
  for (let depth = 1; ancestor && depth < LANGUAGE_ATTRIBUTE_DEPTH; depth += 1) {
    const language = explicitLanguage(ancestor);
    if (language) return language;
    ancestor = ancestor.parent;
  }
  return "";
};

const tableRows = (table: HtmlElement): HtmlElement[] => {
  const head: HtmlElement[] = [];
  const body: HtmlElement[] = [];
  const foot: HtmlElement[] = [];
  for (const child of table.children) {
    if (child.type !== "element") continue;
    if (child.tag === "tr") body.push(child);
    else if (child.tag === "thead" || child.tag === "tbody" || child.tag === "tfoot") {
      const target = child.tag === "thead" ? head : child.tag === "tfoot" ? foot : body;
      for (const row of child.children) {
        if (row.type === "element" && row.tag === "tr") target.push(row);
      }
    }
  }
  return [...head, ...body, ...foot];
};

const rowCells = (row: HtmlElement) =>
  row.children.filter(
    (cell): cell is HtmlElement =>
      cell.type === "element" && (cell.tag === "td" || cell.tag === "th"),
  );

const spanOf = (cell: HtmlElement, name: string) => {
  const value = Number.parseInt(attribute(cell, name) ?? "1", 10);
  return Number.isFinite(value) && value > 1 ? Math.min(value, MAX_TABLE_SPAN) : 1;
};

const documentTitle = (root: HtmlElement): string => {
  const html = root.children.find(
    (child): child is HtmlElement => child.type === "element" && child.tag === "html",
  );
  const head = html?.children.find(
    (child): child is HtmlElement => child.type === "element" && child.tag === "head",
  );
  const title = head?.children.find(
    (child): child is HtmlElement => child.type === "element" && child.tag === "title",
  );
  if (!title) return "";
  const text = title.children.map((child) => (child.type === "text" ? child.value : "")).join("");
  return collapseWhitespace(text).trim();
};

class MarkdownSerializer {
  private writer = new MarkdownWriter();
  private inline: string[] = [];
  private listItemDepth = 0;
  private readonly blockCache = new WeakMap<HtmlElement, boolean>();

  render(root: HtmlElement): string {
    const title = documentTitle(root);
    if (title) this.writer.line(escapeLineStart(escapeText(title)));
    this.writer.paragraphBreak();
    this.blockChildren(root);
    this.flush();
    return this.writer.toString();
  }

  private flush() {
    if (this.inline.length === 0) return;
    const text = this.inline.length === 1 ? this.inline[0]! : this.inline.join("");
    this.inline.length = 0;
    if (text.indexOf("\n") === -1) {
      const line = (text.includes("  ") ? text.replace(/ {2,}/g, " ") : text).trim();
      if (line) this.writer.line(escapeLineStart(line));
      return;
    }
    let pendingBlank = false;
    let emitted = false;
    for (const rawLine of text.split("\n")) {
      const collapsed = rawLine.includes("  ") ? rawLine.replace(/ {2,}/g, " ") : rawLine;
      const line = collapsed.trim();
      if (!line) {
        if (emitted) pendingBlank = true;
        continue;
      }
      if (pendingBlank) this.writer.paragraphBreak();
      pendingBlank = false;
      this.writer.line(escapeLineStart(line));
      emitted = true;
    }
  }

  private hasBlock(element: HtmlElement): boolean {
    const cached = this.blockCache.get(element);
    if (cached !== undefined) return cached;
    let result = false;
    for (const child of element.children) {
      if (child.type !== "element" || isMarkdownRemoved(child)) continue;
      if (BLOCK_ELEMENTS.has(child.tag) || this.hasBlock(child)) {
        result = true;
        break;
      }
    }
    this.blockCache.set(element, result);
    return result;
  }

  private blockChildren(element: HtmlElement) {
    for (const child of element.children) {
      if (child.type === "text") {
        this.inline.push(escapeText(collapseWhitespace(child.value)));
      } else {
        this.block(child);
      }
    }
  }

  private block(element: HtmlElement) {
    if (isMarkdownRemoved(element)) return;
    const tag = element.tag;
    if (tag === "br") {
      this.inline.push("\n");
      return;
    }
    if (tag.length === 2 && tag[0] === "h" && tag[1]! >= "1" && tag[1]! <= "6") {
      this.heading(element, Number(tag[1]));
      return;
    }
    if (LIST_ELEMENTS.has(tag)) return this.list(element);
    if (CODE_BLOCK_ELEMENTS.has(tag)) return this.codeBlock(element);
    switch (tag) {
      case "li":
        return this.listItem(element, "- ");
      case "blockquote":
        return this.blockquote(element);
      case "hr":
        this.flush();
        this.writer.paragraphBreak();
        this.writer.line("---");
        this.writer.paragraphBreak();
        return;
      case "table":
        return this.table(element);
      case "dl":
        return this.genericBlock(element);
      case "dt":
        return this.definitionTerm(element);
      case "dd":
        return this.definitionDescription(element);
    }
    if (BLOCK_ELEMENTS.has(tag)) return this.genericBlock(element);
    if (!this.hasBlock(element)) {
      this.inline.push(this.inlineNode(element, INLINE_ROOT));
      return;
    }
    if (tag === "a" && this.isLinkCard(element)) {
      this.flush();
      this.writer.paragraphBreak();
      this.inline.push(this.inlineNode(element, INLINE_ROOT));
      this.flush();
      this.writer.paragraphBreak();
      return;
    }
    this.blockChildren(element);
  }

  private genericBlock(element: HtmlElement) {
    this.flush();
    this.writer.paragraphBreak();
    this.blockChildren(element);
    this.flush();
    this.writer.paragraphBreak();
  }

  private heading(element: HtmlElement, level: number) {
    this.flush();
    const text = this.inlineChildren(element, INLINE_FLAT)
      .replace(/\s+/g, " ")
      .trim();
    if (!text) return;
    this.writer.paragraphBreak();
    this.writer.line(`${"#".repeat(level)} ${text}`);
    this.writer.paragraphBreak();
  }

  private list(element: HtmlElement) {
    this.flush();
    const nested = this.listItemDepth > 0;
    if (nested) this.writer.tight();
    else this.writer.paragraphBreak();
    const ordered = element.tag === "ol";
    const reversed = ordered && element.attributes.has("reversed");
    const items = element.children.filter(
      (child): child is HtmlElement => child.type === "element" && child.tag === "li",
    );
    const start = Number.parseInt(attribute(element, "start") ?? "", 10);
    let number = Number.isFinite(start) ? start : reversed ? items.length : 1;
    let indent = "";
    for (const child of element.children) {
      if (child.type === "text") {
        if (child.value.trim()) this.inline.push(escapeText(collapseWhitespace(child.value)));
        continue;
      }
      if (child.tag === "li" && !isMarkdownRemoved(child)) {
        const value = Number.parseInt(attribute(child, "value") ?? "", 10);
        if (ordered && Number.isFinite(value)) number = value;
        const marker = ordered ? `${number}. ` : "- ";
        number += reversed ? -1 : 1;
        indent = " ".repeat(marker.length);
        this.listItem(child, marker);
      } else if (LIST_ELEMENTS.has(child.tag) && indent) {
        this.flush();
        this.writer.pushPrefix(indent, indent, true);
        this.listItemDepth += 1;
        this.block(child);
        this.flush();
        this.listItemDepth -= 1;
        this.writer.popPrefix();
      } else {
        this.block(child);
      }
    }
    this.flush();
    if (nested) this.writer.tight();
    else this.writer.paragraphBreak();
  }

  private listItem(element: HtmlElement, marker: string) {
    this.flush();
    this.writer.pushPrefix(marker, " ".repeat(marker.length));
    this.writer.holdBreaks();
    this.listItemDepth += 1;
    this.blockChildren(element);
    this.flush();
    this.listItemDepth -= 1;
    this.writer.popPrefix();
    this.writer.tight();
  }

  private definitionTerm(element: HtmlElement) {
    this.flush();
    const previous = this.previousElementSibling(element);
    if (!previous || previous.tag === "dd") this.writer.paragraphBreak();
    this.blockChildren(element);
    this.flush();
  }

  private definitionDescription(element: HtmlElement) {
    this.flush();
    this.writer.pushPrefix(": ", "  ");
    this.writer.holdBreaks();
    this.blockChildren(element);
    this.flush();
    this.writer.popPrefix();
    this.writer.tight();
  }

  private previousElementSibling(element: HtmlElement): HtmlElement | null {
    const siblings = element.parent?.children ?? [];
    for (let index = siblings.indexOf(element) - 1; index >= 0; index -= 1) {
      const sibling = siblings[index]!;
      if (sibling.type === "element") return sibling;
    }
    return null;
  }

  private blockquote(element: HtmlElement) {
    this.flush();
    this.writer.paragraphBreak();
    this.writer.pushPrefix("> ", "> ");
    this.blockChildren(element);
    this.flush();
    this.writer.popPrefix();
    this.writer.paragraphBreak();
  }

  private codeBlock(element: HtmlElement) {
    this.flush();
    const codes = codeChildren(element);
    if (codes.length === 0) {
      this.fencedCode(textContent(element, true), codeLanguage(element, undefined));
      return;
    }
    for (const code of codes) {
      if (!isMarkdownRemoved(code)) {
        this.fencedCode(textContent(code, true), codeLanguage(element, code));
      }
    }
  }

  private fencedCode(text: string, language: string) {
    const code = text.replace(/\n+$/, "");
    if (!code.trim()) return;
    const fence = "`".repeat(Math.max(3, longestRun(code, "`") + 1));
    this.writer.paragraphBreak();
    this.writer.line(fence + language);
    for (const line of code.split("\n")) this.writer.line(line);
    this.writer.line(fence);
    this.writer.paragraphBreak();
  }

  private isLinkCard(link: HtmlElement): boolean {
    const href = attribute(link, "href")?.trim();
    if (!href || href.startsWith("#") || /^javascript:/i.test(href)) return false;
    let length = 0;
    const visit = (node: HtmlNode): boolean => {
      if (node.type === "text") {
        length += node.value.length;
        return length <= MAX_LINK_CARD_TEXT;
      }
      if (isMarkdownRemoved(node)) return true;
      if (LINK_CARD_BLOCKERS.has(node.tag)) return false;
      return node.children.every(visit);
    };
    return link.children.every(visit) && length > 0;
  }

  private isLayoutTable(table: HtmlElement, rows: HtmlElement[]): boolean {
    const role = attribute(table, "role")?.trim().toLowerCase();
    if (role === "presentation" || role === "none") return true;
    let cells = 0;
    for (const row of rows) cells += rowCells(row).length;
    if (cells <= 1) return true;
    const visit = (node: HtmlNode): boolean => {
      if (node.type === "text") return false;
      if (isMarkdownRemoved(node)) return false;
      if (LAYOUT_CELL_BLOCKERS.has(node.tag)) return true;
      return node.children.some(visit);
    };
    return rows.some((row) => rowCells(row).some((cell) => cell.children.some(visit)));
  }

  private cellMarkdown(cell: HtmlElement): string {
    const writer = this.writer;
    const inline = this.inline;
    const depth = this.listItemDepth;
    this.writer = new MarkdownWriter();
    this.inline = [];
    this.listItemDepth = 0;
    this.blockChildren(cell);
    this.flush();
    const markdown = this.writer.toString();
    this.writer = writer;
    this.inline = inline;
    this.listItemDepth = depth;
    return markdown
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .join("<br>")
      .replace(/\|/g, "\\|");
  }

  private table(table: HtmlElement) {
    this.flush();
    const rows = tableRows(table);
    if (this.isLayoutTable(table, rows)) {
      this.genericBlock(table);
      return;
    }
    const grid: string[][] = [];
    const soleCells: ({ cell: HtmlElement; span: number } | null)[] = [];
    rows.forEach((row, rowIndex) => {
      const cells = (grid[rowIndex] ??= []);
      const visible = rowCells(row).filter((cell) => !isMarkdownRemoved(cell));
      soleCells[rowIndex] =
        visible.length === 1 && cells.length === 0
          ? { cell: visible[0]!, span: spanOf(visible[0]!, "colspan") }
          : null;
      let column = 0;
      for (const cell of visible) {
        while (cells[column] !== undefined) column += 1;
        const columnSpan = spanOf(cell, "colspan");
        const rowSpan = Math.min(spanOf(cell, "rowspan"), rows.length - rowIndex);
        const text = this.cellMarkdown(cell);
        for (let offset = 0; offset < rowSpan; offset += 1) {
          const target = (grid[rowIndex + offset] ??= []);
          for (let span = 0; span < columnSpan; span += 1) {
            target[column + span] = offset === 0 && span === 0 ? text : "";
          }
        }
        column += columnSpan;
      }
    });
    const width = Math.max(0, ...grid.map((row) => row.length));
    if (width === 0 || grid.every((row) => row.every((cell) => !cell))) return;

    const caption = table.children.find(
      (child): child is HtmlElement => child.type === "element" && child.tag === "caption",
    );
    if (caption && !isMarkdownRemoved(caption)) this.genericBlock(caption);

    const spansTable = (rowIndex: number) => {
      const sole = soleCells[rowIndex];
      return width > 1 && sole !== null && sole !== undefined && sole.span >= width;
    };
    let first = 0;
    let last = grid.length - 1;
    while (last - first >= 2 && spansTable(first)) first += 1;
    while (last - first >= 2 && spansTable(last)) last -= 1;
    for (let rowIndex = 0; rowIndex < first; rowIndex += 1) {
      this.genericBlock(soleCells[rowIndex]!.cell);
    }

    const format = (row: string[]) => {
      const cells: string[] = [];
      for (let column = 0; column < width; column += 1) cells.push(row[column] ?? "");
      return `| ${cells.join(" | ")} |`;
    };
    this.writer.paragraphBreak();
    const [header = [], ...body] = grid.slice(first, last + 1);
    this.writer.line(format(header));
    this.writer.line(`|${" --- |".repeat(width)}`);
    for (const row of body) {
      if (row.some(Boolean)) this.writer.line(format(row));
    }
    this.writer.paragraphBreak();
    for (let rowIndex = last + 1; rowIndex < grid.length; rowIndex += 1) {
      this.genericBlock(soleCells[rowIndex]!.cell);
    }
  }

  private inlineChildren(element: HtmlElement, context: InlineFlags): string {
    let text = "";
    for (const child of element.children) {
      text +=
        child.type === "text"
          ? escapeText(collapseWhitespace(child.value))
          : this.inlineNode(child, context);
    }
    return text;
  }

  private inlineNode(element: HtmlElement, context: InlineFlags): string {
    if (isMarkdownRemoved(element)) return "";
    const tag = element.tag;
    if (tag === "br") return (context & INLINE_FLAT) !== 0 ? " " : "\n";
    if (tag === "img") return this.image(element);
    if (tag === "a") return this.link(element, context);
    if (tag === "math") return this.math(element);
    if (INLINE_CODE_ELEMENTS.has(tag)) return codeSpan(textContent(element, false));
    if (CODE_BLOCK_ELEMENTS.has(tag)) return ` ${codeSpan(textContent(element, false))} `;
    if (STRONG_ELEMENTS.has(tag)) {
      if ((context & INLINE_STRONG) !== 0) return this.inlineChildren(element, context);
      return wrapInline(this.inlineChildren(element, context | INLINE_STRONG), "**");
    }
    if (EMPHASIS_ELEMENTS.has(tag)) {
      if ((context & INLINE_EMPHASIS) !== 0) return this.inlineChildren(element, context);
      return wrapInline(this.inlineChildren(element, context | INLINE_EMPHASIS), "*");
    }
    if (STRIKE_ELEMENTS.has(tag)) {
      if ((context & INLINE_STRIKE) !== 0) return this.inlineChildren(element, context);
      return wrapInline(this.inlineChildren(element, context | INLINE_STRIKE), "~~");
    }
    if (BLOCK_ELEMENTS.has(tag)) {
      return ` ${this.inlineChildren(element, context | INLINE_FLAT)} `;
    }
    return this.inlineChildren(element, context);
  }

  private link(element: HtmlElement, context: InlineFlags): string {
    const href = attribute(element, "href")?.trim();
    if ((context & INLINE_LINK) !== 0) return this.inlineChildren(element, context);
    const content = this.inlineChildren(element, context | INLINE_LINK | INLINE_FLAT);
    if (!href || href.startsWith("#") || /^javascript:/i.test(href)) {
      return PERMALINK_MARKER.test(content) ? "" : content;
    }
    const { leading, inner, trailing } = splitFlanking(content);
    if (!inner) return leading || trailing ? " " : "";
    return `${leading}[${inner.replace(/\s+/g, " ")}](${escapeUrl(href)})${trailing}`;
  }

  private math(element: HtmlElement): string {
    const findTex = (node: HtmlNode): string | undefined => {
      if (node.type === "text") return undefined;
      if (
        node.tag === "annotation" &&
        attribute(node, "encoding")?.toLowerCase() === "application/x-tex"
      ) {
        return textContent(node, false);
      }
      for (const child of node.children) {
        const tex = findTex(child);
        if (tex !== undefined) return tex;
      }
      return undefined;
    };
    const tex = collapseWhitespace(
      findTex(element) ?? attribute(element, "alttext") ?? textContent(element, false),
    ).trim();
    return tex ? `$${tex}$` : "";
  }

  private image(element: HtmlElement): string {
    const alt = attribute(element, "alt");
    if (alt !== undefined && !alt.trim()) return "";
    if (attribute(element, "width") === "1" && attribute(element, "height") === "1") {
      return "";
    }
    const altText = collapseWhitespace(alt ?? "").trim().replace(/[[\]\\]/g, "\\$&");
    let source = attribute(element, "src")?.trim();
    if (!source || source.startsWith("data:")) {
      source = (attribute(element, "data-src") ?? attribute(element, "data-lazy-src"))?.trim();
    }
    if (!source || source.startsWith("data:")) return altText;
    return `![${altText}](${escapeUrl(source)})`;
  }
}

export const htmlToMarkdown = (html: string): string =>
  new MarkdownSerializer()
    .render(parseHtml(html))
    .replace(/\n{3,}/g, "\n\n")
    .trim();
