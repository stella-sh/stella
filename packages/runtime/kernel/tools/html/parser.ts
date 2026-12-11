import { decodeCharacterReferences } from "./entities.js";

export type HtmlNamespace = "html" | "svg" | "math";

export type HtmlElement = {
  readonly type: "element";
  readonly tag: string;
  readonly namespace: HtmlNamespace;
  readonly attributes: ReadonlyMap<string, string>;
  readonly children: HtmlNode[];
  parent: HtmlElement | null;
};

export type HtmlText = {
  readonly type: "text";
  value: string;
};

export type HtmlNode = HtmlElement | HtmlText;

const setOf = (...names: string[]) => new Set(names);

const VOID_ELEMENTS = setOf(
  "area",
  "base",
  "basefont",
  "bgsound",
  "br",
  "col",
  "embed",
  "frame",
  "hr",
  "img",
  "input",
  "keygen",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
);
const RAW_TEXT_ELEMENTS = setOf(
  "script",
  "style",
  "xmp",
  "iframe",
  "noembed",
  "noframes",
  "noscript",
);
const ESCAPABLE_RAW_TEXT_ELEMENTS = setOf("textarea", "title");
const HEAD_ELEMENTS = setOf(
  "base",
  "basefont",
  "bgsound",
  "link",
  "meta",
  "title",
  "style",
  "script",
  "noscript",
  "template",
  "noframes",
);
const CLOSES_PARAGRAPH = setOf(
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "address",
  "article",
  "aside",
  "blockquote",
  "center",
  "details",
  "dialog",
  "dir",
  "div",
  "dl",
  "fieldset",
  "figcaption",
  "figure",
  "footer",
  "form",
  "header",
  "hgroup",
  "hr",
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
  "ul",
  "xmp",
);
const HEADINGS = setOf("h1", "h2", "h3", "h4", "h5", "h6");
const FORMATTING_ELEMENTS = setOf(
  "a",
  "b",
  "big",
  "code",
  "em",
  "font",
  "i",
  "nobr",
  "s",
  "small",
  "strike",
  "strong",
  "tt",
  "u",
);
const SCOPED_END_TAGS = setOf(
  "address",
  "article",
  "aside",
  "blockquote",
  "button",
  "center",
  "details",
  "dialog",
  "dir",
  "div",
  "dl",
  "fieldset",
  "figcaption",
  "figure",
  "footer",
  "form",
  "header",
  "hgroup",
  "listing",
  "main",
  "menu",
  "nav",
  "ol",
  "pre",
  "search",
  "section",
  "select",
  "summary",
  "ul",
);
const SPECIAL_ELEMENTS = setOf(
  "address",
  "applet",
  "area",
  "article",
  "aside",
  "base",
  "basefont",
  "bgsound",
  "blockquote",
  "body",
  "br",
  "button",
  "caption",
  "center",
  "col",
  "colgroup",
  "dd",
  "details",
  "dir",
  "div",
  "dl",
  "dt",
  "embed",
  "fieldset",
  "figcaption",
  "figure",
  "footer",
  "form",
  "frame",
  "frameset",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "head",
  "header",
  "hgroup",
  "hr",
  "html",
  "iframe",
  "img",
  "input",
  "keygen",
  "li",
  "link",
  "listing",
  "main",
  "marquee",
  "menu",
  "meta",
  "nav",
  "noembed",
  "noframes",
  "noscript",
  "object",
  "ol",
  "p",
  "param",
  "plaintext",
  "pre",
  "script",
  "search",
  "section",
  "select",
  "source",
  "style",
  "summary",
  "table",
  "tbody",
  "td",
  "template",
  "textarea",
  "tfoot",
  "th",
  "thead",
  "title",
  "tr",
  "track",
  "ul",
  "wbr",
  "xmp",
);
const FORMATTING_MARKERS = setOf(
  "applet",
  "caption",
  "marquee",
  "object",
  "template",
  "td",
  "th",
);
const SCOPE_BOUNDARIES = setOf(
  "applet",
  "caption",
  "html",
  "table",
  "td",
  "th",
  "marquee",
  "object",
  "template",
);
const LIST_ITEM_SCOPE_BOUNDARIES = new Set([...SCOPE_BOUNDARIES, "ol", "ul"]);
const BUTTON_SCOPE_BOUNDARIES = new Set([...SCOPE_BOUNDARIES, "button"]);
const TABLE_SCOPE_BOUNDARIES = setOf("html", "table", "template");
const TABLE_SECTIONS = setOf("tbody", "thead", "tfoot");
const TABLE_CONTEXT = setOf("table", "tbody", "thead", "tfoot", "tr");
const TABLE_STRUCTURE = setOf(
  "caption",
  "colgroup",
  "col",
  "tbody",
  "thead",
  "tfoot",
  "tr",
  "td",
  "th",
);
const ALLOWED_IN_TABLE = setOf("script", "style", "template", "form");
const FOREIGN_BREAKOUT = setOf(
  "b",
  "big",
  "blockquote",
  "body",
  "br",
  "center",
  "code",
  "dd",
  "div",
  "dl",
  "dt",
  "em",
  "embed",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "head",
  "hr",
  "i",
  "img",
  "li",
  "listing",
  "menu",
  "meta",
  "nobr",
  "ol",
  "p",
  "pre",
  "ruby",
  "s",
  "small",
  "span",
  "strong",
  "strike",
  "sub",
  "sup",
  "table",
  "tt",
  "u",
  "ul",
  "var",
);
const HTML_INTEGRATION_POINTS = setOf(
  "foreignobject",
  "desc",
  "title",
  "mi",
  "mo",
  "mn",
  "ms",
  "mtext",
  "annotation-xml",
);

const NO_FORMATTING_RECONSTRUCTION = new Set([
  ...CLOSES_PARAGRAPH,
  ...HEAD_ELEMENTS,
  ...TABLE_STRUCTURE,
  "li",
  "dd",
  "dt",
  "textarea",
  "iframe",
  "noembed",
]);

const MAX_OPEN_ELEMENTS = 512;
const LI_TAG_SET = setOf("li");
const DD_DT_TAG_SET = setOf("dd", "dt");

const WHITESPACE_ONLY = /^[\t\n\f\r ]*$/;
const RAW_TEXT_END = new Map<string, RegExp>();

const isTagSpaceOrSlash = (code: number): boolean =>
  code === 32 || code === 9 || code === 10 || code === 12 || code === 13 || code === 47;

const isTagSpace = (code: number): boolean =>
  code === 32 || code === 9 || code === 10 || code === 12 || code === 13;

const isTagNameEnd = (code: number): boolean =>
  code === 62 || isTagSpaceOrSlash(code);

const isAsciiAlpha = (code: number): boolean =>
  (code >= 65 && code <= 90) || (code >= 97 && code <= 122);

const rawTextEnd = (tag: string): RegExp => {
  let pattern = RAW_TEXT_END.get(tag);
  if (!pattern) {
    pattern = new RegExp(`</${tag}[\\t\\n\\f\\r />]`, "gi");
    RAW_TEXT_END.set(tag, pattern);
  }
  return pattern;
};

const createElement = (
  tag: string,
  namespace: HtmlNamespace,
  attributes: ReadonlyMap<string, string>,
): HtmlElement => ({
  type: "element",
  tag,
  namespace,
  attributes,
  children: [],
  parent: null,
});

const EMPTY_ATTRIBUTES: ReadonlyMap<string, string> = new Map();

const appendText = (parent: HtmlElement, value: string, before?: HtmlNode) => {
  if (!value) return;
  const children = parent.children;
  if (before === undefined) {
    const previous = children[children.length - 1];
    if (previous?.type === "text") {
      previous.value += value;
      return;
    }
    children.push({ type: "text", value });
    return;
  }
  const index = children.indexOf(before);
  const previous = children[index - 1];
  if (previous?.type === "text") {
    previous.value += value;
    return;
  }
  children.splice(index, 0, { type: "text", value });
};

export const parseHtml = (input: string): HtmlElement => {
  let html = input;
  if (html.includes("\r")) html = html.replace(/\r\n?/g, "\n");
  if (html.includes("\0")) html = html.replace(/\0/g, "");
  const length = html.length;

  const root = createElement("#document", "html", EMPTY_ATTRIBUTES);
  const stack: HtmlElement[] = [root];
  let htmlElement: HtmlElement | null = null;
  let head: HtmlElement | null = null;
  let body: HtmlElement | null = null;
  let headOpen = false;
  let skipNewline = false;

  const current = () => stack[stack.length - 1]!;

  const activeFormatting: (HtmlElement | null)[] = [];

  const clearFormattingToMarker = () => {
    while (activeFormatting.length > 0) {
      if (activeFormatting.pop() === null) return;
    }
  };

  const popTo = (index: number) => {
    for (let open = stack.length - 1; open >= index; open -= 1) {
      const element = stack[open]!;
      if (element.namespace === "html" && FORMATTING_MARKERS.has(element.tag)) {
        clearFormattingToMarker();
      }
    }
    stack.length = index;
  };

  const activeFormattingIndex = (tag: string) => {
    for (let index = activeFormatting.length - 1; index >= 0; index -= 1) {
      const entry = activeFormatting[index];
      if (entry === null || entry === undefined) return -1;
      if (entry.tag === tag) return index;
    }
    return -1;
  };

  const sameAttributes = (left: HtmlElement, right: HtmlElement) => {
    if (left.attributes.size !== right.attributes.size) return false;
    for (const [name, value] of left.attributes) {
      if (right.attributes.get(name) !== value) return false;
    }
    return true;
  };

  const pushActiveFormatting = (element: HtmlElement) => {
    let matches = 0;
    let earliest = -1;
    for (let index = activeFormatting.length - 1; index >= 0; index -= 1) {
      const entry = activeFormatting[index];
      if (entry === null || entry === undefined) break;
      if (entry.tag === element.tag && sameAttributes(entry, element)) {
        matches += 1;
        earliest = index;
      }
    }
    if (matches >= 3) activeFormatting.splice(earliest, 1);
    activeFormatting.push(element);
  };

  const findInScope = (
    matches: (element: HtmlElement) => boolean,
    boundaries: ReadonlySet<string>,
  ): number => {
    for (let index = stack.length - 1; index > 0; index -= 1) {
      const element = stack[index]!;
      if (matches(element)) return index;
      if (element.namespace !== "html") {
        if (HTML_INTEGRATION_POINTS.has(element.tag)) return -1;
        continue;
      }
      if (boundaries.has(element.tag)) return -1;
    }
    return -1;
  };

  const findTagInScope = (tag: string, boundaries: ReadonlySet<string>) =>
    findInScope(
      (element) => element.namespace === "html" && element.tag === tag,
      boundaries,
    );

  const ensureHtml = () => {
    if (htmlElement) return;
    htmlElement = createElement("html", "html", EMPTY_ATTRIBUTES);
    htmlElement.parent = root;
    root.children.push(htmlElement);
    stack.push(htmlElement);
  };

  const ensureHead = () => {
    ensureHtml();
    if (head) return;
    head = createElement("head", "html", EMPTY_ATTRIBUTES);
    head.parent = htmlElement;
    htmlElement!.children.push(head);
    stack.push(head);
    headOpen = true;
  };

  const closeHead = () => {
    if (!headOpen) return;
    const index = stack.lastIndexOf(head!);
    if (index !== -1) popTo(index);
    headOpen = false;
  };

  const ensureBody = (attributes: ReadonlyMap<string, string> = EMPTY_ATTRIBUTES) => {
    if (body) return;
    ensureHead();
    closeHead();
    body = createElement("body", "html", attributes);
    body.parent = htmlElement;
    htmlElement!.children.push(body);
    stack.push(body);
  };

  const fosterTarget = (): { parent: HtmlElement; before?: HtmlNode } => {
    for (let index = stack.length - 1; index > 0; index -= 1) {
      const element = stack[index]!;
      if (element.tag === "table" && element.namespace === "html") {
        if (element.parent) return { parent: element.parent, before: element };
        return { parent: stack[index - 1]! };
      }
    }
    return { parent: current() };
  };

  const shouldFoster = (tag: string | null) => {
    const node = current();
    return (
      node.namespace === "html" &&
      TABLE_CONTEXT.has(node.tag) &&
      (tag === null || (!ALLOWED_IN_TABLE.has(tag) && !TABLE_STRUCTURE.has(tag)))
    );
  };

  const insertText = (value: string) => {
    if (!value) return;
    if (!body) {
      if (WHITESPACE_ONLY.test(value)) return;
      ensureBody();
    }
    if (shouldFoster(null) && !WHITESPACE_ONLY.test(value)) {
      const { parent, before } = fosterTarget();
      appendText(parent, value, before);
      return;
    }
    if (current().namespace === "html") reconstructFormatting();
    appendText(current(), value);
  };

  const insertElement = (
    tag: string,
    namespace: HtmlNamespace,
    attributes: ReadonlyMap<string, string>,
    push: boolean,
  ): HtmlElement => {
    const element = createElement(tag, namespace, attributes);
    if (namespace === "html" && shouldFoster(tag)) {
      const { parent, before } = fosterTarget();
      element.parent = parent;
      const index = before ? parent.children.indexOf(before) : -1;
      if (index === -1) parent.children.push(element);
      else parent.children.splice(index, 0, element);
    } else {
      const parent = current();
      element.parent = parent;
      parent.children.push(element);
    }
    if (push && stack.length < MAX_OPEN_ELEMENTS) {
      stack.push(element);
      if (namespace === "html" && FORMATTING_MARKERS.has(tag)) {
        activeFormatting.push(null);
      }
    }
    return element;
  };

  function reconstructFormatting() {
    if (activeFormatting.length === 0 || stack.length >= MAX_OPEN_ELEMENTS) return;
    const last = activeFormatting.length - 1;
    const newest = activeFormatting[last];
    if (!newest || stack.includes(newest)) return;
    let first = last;
    while (first > 0) {
      const previous = activeFormatting[first - 1];
      if (!previous || stack.includes(previous)) break;
      first -= 1;
    }
    for (let index = first; index <= last && stack.length < MAX_OPEN_ELEMENTS; index += 1) {
      const entry = activeFormatting[index]!;
      activeFormatting[index] = insertElement(entry.tag, "html", entry.attributes, true);
    }
  }

  const endFormatting = (tag: string) => {
    const entryIndex = activeFormattingIndex(tag);
    if (entryIndex === -1) {
      closeOtherElement(tag);
      return;
    }
    const element = activeFormatting[entryIndex]!;
    const stackIndex = stack.lastIndexOf(element);
    if (stackIndex === -1) {
      activeFormatting.splice(entryIndex, 1);
      return;
    }
    if (findInScope((open) => open === element, SCOPE_BOUNDARIES) === -1) return;
    activeFormatting.splice(entryIndex, 1);
    const hasFurthestBlock = stack
      .slice(stackIndex + 1)
      .some((open) => open.namespace === "html" && SPECIAL_ELEMENTS.has(open.tag));
    if (hasFurthestBlock) stack.splice(stackIndex, 1);
    else popTo(stackIndex);
  };

  function closeOtherElement(tag: string) {
    for (let index = stack.length - 1; index > 0; index -= 1) {
      const element = stack[index]!;
      if (element.tag === tag) {
        popTo(index);
        return;
      }
      if (element.namespace === "html" && SPECIAL_ELEMENTS.has(element.tag)) return;
    }
  }

  const closeParagraph = () => {
    const index = findTagInScope("p", BUTTON_SCOPE_BOUNDARIES);
    if (index !== -1) popTo(index);
  };

  const closeListItem = (tags: ReadonlySet<string>) => {
    for (let index = stack.length - 1; index > 0; index -= 1) {
      const element = stack[index]!;
      if (element.namespace === "html" && tags.has(element.tag)) {
        popTo(index);
        return;
      }
      if (
        SPECIAL_ELEMENTS.has(element.tag) &&
        element.tag !== "address" &&
        element.tag !== "div" &&
        element.tag !== "p"
      ) {
        return;
      }
    }
  };

  const nearestTable = () => findTagInScope("table", TABLE_SCOPE_BOUNDARIES);

  const startTableStructure = (
    tag: string,
    attributes: ReadonlyMap<string, string>,
  ): boolean => {
    const table = nearestTable();
    if (table === -1) return false;
    let keep = table + 1;
    if (tag === "tr" || tag === "td" || tag === "th") {
      const section = stack[keep];
      if (section && TABLE_SECTIONS.has(section.tag)) keep += 1;
      if (tag !== "tr" && stack[keep]?.tag === "tr") keep += 1;
    }
    if (tag === "col" && stack[keep]?.tag === "colgroup") keep += 1;
    popTo(Math.min(keep, stack.length));
    if ((tag === "td" || tag === "th") && current().tag !== "tr") {
      insertElement("tr", "html", EMPTY_ATTRIBUTES, true);
    }
    insertElement(tag, "html", attributes, tag !== "col");
    return true;
  };

  const endTableStructure = (tag: string) => {
    const table = nearestTable();
    if (table === -1) return;
    if (tag === "table") {
      popTo(table);
      return;
    }
    for (let index = stack.length - 1; index > table; index -= 1) {
      if (stack[index]!.tag === tag) {
        popTo(index);
        return;
      }
    }
  };

  const readRawText = (element: HtmlElement, start: number, escapable: boolean): number => {
    const pattern = rawTextEnd(element.tag);
    pattern.lastIndex = start;
    const match = pattern.exec(html);
    const end = match ? match.index : length;
    let text = html.slice(start, end);
    if (escapable) {
      if (skipNewline && text.startsWith("\n")) text = text.slice(1);
      text = decodeCharacterReferences(text);
    }
    skipNewline = false;
    appendText(element, text);
    return end;
  };

  const startTag = (
    tag: string,
    attributes: ReadonlyMap<string, string>,
    selfClosing: boolean,
  ): HtmlElement | null => {
    const node = current();
    if (
      node.namespace !== "html" &&
      !HTML_INTEGRATION_POINTS.has(node.tag)
    ) {
      const breaksOut =
        FOREIGN_BREAKOUT.has(tag) ||
        (tag === "font" &&
          (attributes.has("color") ||
            attributes.has("face") ||
            attributes.has("size")));
      if (!breaksOut) {
        insertElement(tag, node.namespace, attributes, !selfClosing);
        return null;
      }
      while (
        stack.length > 1 &&
        current().namespace !== "html" &&
        !HTML_INTEGRATION_POINTS.has(current().tag)
      ) {
        stack.pop();
      }
    }

    if (tag === "html") {
      ensureHtml();
      return null;
    }
    if (!body) {
      if (tag === "head") {
        ensureHead();
        return null;
      }
      if (tag === "body") {
        ensureBody(attributes);
        return null;
      }
      if (HEAD_ELEMENTS.has(tag)) {
        ensureHead();
        if (!headOpen) stack.push(head!);
        const element = insertElement(tag, "html", attributes, !VOID_ELEMENTS.has(tag));
        if (!headOpen) {
          if (current() === element) stack.splice(stack.length - 2, 1);
          else stack.pop();
        }
        return element;
      }
      ensureBody();
    } else if (tag === "head" || tag === "body") {
      return null;
    }

    if (tag === "svg" || tag === "math") {
      insertElement(tag, tag === "svg" ? "svg" : "math", attributes, !selfClosing);
      return null;
    }
    if (TABLE_STRUCTURE.has(tag)) {
      startTableStructure(tag, attributes);
      return null;
    }
    if (tag === "table" && TABLE_CONTEXT.has(current().tag)) {
      const table = nearestTable();
      if (table !== -1) popTo(table);
    }
    if (tag === "image") tag = "img";
    if (CLOSES_PARAGRAPH.has(tag)) closeParagraph();

    if (HEADINGS.has(tag)) {
      if (HEADINGS.has(current().tag)) stack.pop();
    } else if (tag === "li") {
      closeListItem(LI_TAG_SET);
      closeParagraph();
    } else if (tag === "dd" || tag === "dt") {
      closeListItem(DD_DT_TAG_SET);
      closeParagraph();
    } else if (tag === "a") {
      const entryIndex = activeFormattingIndex("a");
      if (entryIndex !== -1) {
        const previous = activeFormatting[entryIndex]!;
        endFormatting("a");
        const stale = activeFormatting.indexOf(previous);
        if (stale !== -1) activeFormatting.splice(stale, 1);
        const open = stack.lastIndexOf(previous);
        if (open !== -1) stack.splice(open, 1);
      }
    } else if (tag === "nobr" || tag === "button") {
      const index = findTagInScope(tag, SCOPE_BOUNDARIES);
      if (index !== -1) popTo(index);
    } else if (tag === "option") {
      if (current().tag === "option") stack.pop();
    } else if (tag === "optgroup") {
      if (current().tag === "option") stack.pop();
      if (current().tag === "optgroup") stack.pop();
    } else if (tag === "hr") {
      insertElement(tag, "html", attributes, false);
      return null;
    }

    if (!NO_FORMATTING_RECONSTRUCTION.has(tag)) reconstructFormatting();
    const element = insertElement(tag, "html", attributes, !VOID_ELEMENTS.has(tag));
    if (FORMATTING_ELEMENTS.has(tag) && current() === element) pushActiveFormatting(element);
    if (tag === "pre" || tag === "listing" || tag === "textarea") skipNewline = true;
    return element;
  };

  const endTag = (tag: string) => {
    if (current().namespace !== "html") {
      for (let index = stack.length - 1; index > 0; index -= 1) {
        const element = stack[index]!;
        if (element.namespace === "html") break;
        if (element.tag === tag) {
          popTo(index);
          return;
        }
      }
    }
    if (tag === "head") {
      closeHead();
      return;
    }
    if (tag === "body" || tag === "html") return;
    if (tag === "br") {
      startTag("br", EMPTY_ATTRIBUTES, false);
      return;
    }
    if (!body) {
      if (current().tag === tag) stack.pop();
      return;
    }
    if (TABLE_STRUCTURE.has(tag) || tag === "table") {
      endTableStructure(tag);
      return;
    }
    if (tag === "p") {
      const index = findTagInScope("p", BUTTON_SCOPE_BOUNDARIES);
      if (index === -1) insertElement("p", "html", EMPTY_ATTRIBUTES, false);
      else popTo(index);
      return;
    }
    if (tag === "li") {
      const index = findTagInScope("li", LIST_ITEM_SCOPE_BOUNDARIES);
      if (index !== -1) popTo(index);
      return;
    }
    if (tag === "dd" || tag === "dt") {
      const index = findTagInScope(tag, SCOPE_BOUNDARIES);
      if (index !== -1) popTo(index);
      return;
    }
    if (HEADINGS.has(tag)) {
      const index = findInScope(
        (element) => element.namespace === "html" && HEADINGS.has(element.tag),
        SCOPE_BOUNDARIES,
      );
      if (index !== -1) popTo(index);
      return;
    }
    if (FORMATTING_ELEMENTS.has(tag)) {
      endFormatting(tag);
      return;
    }
    if (SCOPED_END_TAGS.has(tag)) {
      const index = findTagInScope(tag, SCOPE_BOUNDARIES);
      if (index !== -1) popTo(index);
      return;
    }
    closeOtherElement(tag);
  };

  const readAttributes = (
    start: number,
    collect: boolean,
  ): { end: number; attributes: ReadonlyMap<string, string>; selfClosing: boolean } | null => {
    let position = start;
    if (position < length && html.charCodeAt(position) === 62) {
      return { end: position + 1, attributes: EMPTY_ATTRIBUTES, selfClosing: false };
    }
    let attributes: Map<string, string> | null = null;
    let selfClosing = false;
    for (;;) {
      const spaceStart = position;
      while (position < length && isTagSpaceOrSlash(html.charCodeAt(position))) {
        position += 1;
      }
      selfClosing = position > spaceStart && html.charCodeAt(position - 1) === 47;
      if (position >= length) return null;
      if (html.charCodeAt(position) === 62) {
        return { end: position + 1, attributes: attributes ?? EMPTY_ATTRIBUTES, selfClosing };
      }
      const nameStart = position;
      let hasUpper = false;
      let code = html.charCodeAt(position);
      if (isTagNameEnd(code)) return null;
      if (code >= 65 && code <= 90) hasUpper = true;
      position += 1;
      while (position < length) {
        code = html.charCodeAt(position);
        if (code === 61 || isTagNameEnd(code)) break;
        if (code >= 65 && code <= 90) hasUpper = true;
        position += 1;
      }
      const nameEnd = position;
      let valStart = -1;
      let valEnd = -1;
      let probe = position;
      while (probe < length && isTagSpace(html.charCodeAt(probe))) {
        probe += 1;
      }
      if (probe < length && html.charCodeAt(probe) === 61) {
        probe += 1;
        while (probe < length && isTagSpace(html.charCodeAt(probe))) {
          probe += 1;
        }
        const quoteCode = probe < length ? html.charCodeAt(probe) : 0;
        if (quoteCode === 34 || quoteCode === 39) {
          const closeQuote = html.indexOf(quoteCode === 34 ? '"' : "'", probe + 1);
          if (closeQuote !== -1) {
            valStart = probe + 1;
            valEnd = closeQuote;
            position = closeQuote + 1;
          } else {
            valStart = probe;
            while (probe < length && html.charCodeAt(probe) !== 62 && !isTagSpace(html.charCodeAt(probe))) {
              probe += 1;
            }
            valEnd = probe;
            position = probe;
          }
        } else {
          valStart = probe;
          while (probe < length && html.charCodeAt(probe) !== 62 && !isTagSpace(html.charCodeAt(probe))) {
            probe += 1;
          }
          valEnd = probe;
          position = probe;
        }
      }
      if (collect) {
        if (!attributes) attributes = new Map<string, string>();
        const rawName = html.slice(nameStart, nameEnd);
        const name = hasUpper ? rawName.toLowerCase() : rawName;
        if (!attributes.has(name)) {
          const rawVal = valStart === -1 ? "" : html.slice(valStart, valEnd);
          attributes.set(name, rawVal ? decodeCharacterReferences(rawVal, true) : "");
        }
      }
    }
  };

  let position = 0;
  while (position < length) {
    const open = html.indexOf("<", position);
    if (open === -1) {
      insertCharacters(html.slice(position));
      break;
    }
    if (open > position) insertCharacters(html.slice(position, open));
    position = open;
    const next = html.charCodeAt(open + 1);

    if (next === 33) {
      if (html.startsWith("<!--", open)) {
        if (html.startsWith(">", open + 4)) position = open + 5;
        else if (html.startsWith("->", open + 4)) position = open + 6;
        else {
          const end = html.indexOf("-->", open + 4);
          position = end === -1 ? length : end + 3;
        }
        continue;
      }
      if (html.startsWith("<![CDATA[", open) && current().namespace !== "html") {
        const end = html.indexOf("]]>", open + 9);
        insertText(html.slice(open + 9, end === -1 ? length : end));
        position = end === -1 ? length : end + 3;
        continue;
      }
      const end = html.indexOf(">", open + 2);
      position = end === -1 ? length : end + 1;
      continue;
    }
    if (next === 63) {
      const end = html.indexOf(">", open + 2);
      position = end === -1 ? length : end + 1;
      continue;
    }
    if (next === 47) {
      const nameStart = open + 2;
      const firstCode = nameStart < length ? html.charCodeAt(nameStart) : 0;
      if (!isAsciiAlpha(firstCode)) {
        if (firstCode === 62) position = open + 3;
        else if (nameStart >= length) {
          insertCharacters("</");
          position = length;
        } else {
          const end = html.indexOf(">", nameStart);
          position = end === -1 ? length : end + 1;
        }
        continue;
      }
      let nameEnd = nameStart + 1;
      let hasUpper = firstCode >= 65 && firstCode <= 90;
      while (nameEnd < length) {
        const code = html.charCodeAt(nameEnd);
        if (isTagNameEnd(code)) break;
        if (code >= 65 && code <= 90) hasUpper = true;
        nameEnd += 1;
      }
      const tag = readAttributes(nameEnd, false);
      if (!tag) break;
      position = tag.end;
      skipNewline = false;
      const rawName = html.slice(nameStart, nameEnd);
      endTag(hasUpper ? rawName.toLowerCase() : rawName);
      continue;
    }
    if (isAsciiAlpha(next)) {
      const nameStart = open + 1;
      let nameEnd = nameStart + 1;
      let hasUpper = next >= 65 && next <= 90;
      while (nameEnd < length) {
        const code = html.charCodeAt(nameEnd);
        if (isTagNameEnd(code)) break;
        if (code >= 65 && code <= 90) hasUpper = true;
        nameEnd += 1;
      }
      const rawName = html.slice(nameStart, nameEnd);
      const name = hasUpper ? rawName.toLowerCase() : rawName;
      const tag = readAttributes(nameEnd, true);
      if (!tag) break;
      position = tag.end;
      skipNewline = false;
      const element = startTag(name, tag.attributes, tag.selfClosing);
      if (!element || element.namespace !== "html") continue;
      if (RAW_TEXT_ELEMENTS.has(element.tag)) {
        position = readRawText(element, position, false);
      } else if (ESCAPABLE_RAW_TEXT_ELEMENTS.has(element.tag)) {
        position = readRawText(element, position, true);
      } else if (element.tag === "plaintext") {
        appendText(element, html.slice(position));
        position = length;
      }
      continue;
    }
    insertCharacters("<");
    position = open + 1;
  }

  return root;

  function insertCharacters(raw: string) {
    let text = raw;
    if (skipNewline) {
      skipNewline = false;
      if (text.startsWith("\n")) text = text.slice(1);
    }
    insertText(decodeCharacterReferences(text));
  }
};
