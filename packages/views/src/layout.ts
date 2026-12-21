import type { ViewChild, ViewNode } from "./protocol";

// Chat needs to know which blocks get a viewport before their first draw, without loading the compiler.
export { isRuneViewSource } from "./rune-source";

export const VIEW_CENTRE_PROP = "$centre";

export const viewGrow = (value: unknown): number | undefined => (typeof value === "number" ? value : value === true ? 1 : undefined);

const isNode = (child: ViewChild | null | undefined): child is ViewNode => typeof child === "object" && child !== null;

const narrows = (value: unknown): boolean =>
  typeof value === "number" || value === "fit" || (typeof value === "string" && /^\d+(\.\d+)?%$/u.test(value) && parseFloat(value) < 100);

const limitsWidth = (node: ViewNode): boolean => narrows(node.p?.maxWidth) || narrows(node.p?.width);

const isWrapper = (node: ViewNode): boolean => {
  if (node.t !== "Column" && !(node.t === "Scroll" && !node.p?.horizontal)) return false;
  const align = node.p?.align;
  if (align !== undefined && align !== "stretch" && align !== "center") return false;
  return (node.c ?? []).filter((child) => !(typeof child === "string" && !child.trim())).length === 1;
};

const LAYOUT_TYPES = new Set(["Column", "Row", "Grid", "Stack", "Scroll", "Pressable"]);
const MAX_DEPTH = 4;

const centred = new WeakMap<ViewNode, ViewChild>();

export function centreViewContent(tree: ViewChild | null): ViewChild | null {
  if (!isNode(tree)) return tree;
  const cached = centred.get(tree);
  if (cached) return cached;
  const mark = (node: ViewNode, depth: number): ViewNode | null => {
    if (!LAYOUT_TYPES.has(node.t)) return null;
    if (limitsWidth(node)) {
      const p = node.p ?? {};
      return { ...node, p: { ...p, ...(p.width === undefined ? { width: "full" } : {}), [VIEW_CENTRE_PROP]: true } };
    }
    if (depth >= MAX_DEPTH || !isWrapper(node)) return null;
    const children = node.c ?? [];
    const at = children.findIndex(isNode);
    const inner = at >= 0 ? mark(children[at] as ViewNode, depth + 1) : null;
    if (!inner) return null;
    const c = children.slice();
    c[at] = inner;
    return { ...node, c };
  };
  const out = mark(tree, 0) ?? tree;
  centred.set(tree, out);
  return out;
}

// Small, fixed-size controls (a couple of buttons, one figure) that have nothing to stretch.
const COMPACT_LEAVES = new Set(["Text", "Icon", "Button", "Checkbox", "Switch", "Segmented", "Select", "DatePicker", "Pressable"]);
const COMPACT_RUNE = new Set(["col", "row", "box", "text", "rich", "icon"]);
const COMPACT_LAYOUT = new Set(["Column", "Row", "Stack"]);
const SPREADS = new Set(["between", "around", "evenly", "space-between", "space-around", "space-evenly"]);
const COMPACT_MAX_NODES = 12;
const COMPACT_MAX_TEXT = 80;

// A wrapping row of choices can use the whole line, but doesn't require it.
const choiceRow = (node: ViewNode): boolean =>
  node.p?.runeTag === "row" && node.p.wrap === true && node.p.w === "full" && Boolean(node.c?.length) &&
  node.c!.every((part) => isNode(part) && part.t === "Rune" && part.h?.onPress !== undefined);

function isCompact(tree: ViewNode): boolean {
  let nodes = 0;
  let text = 0;
  const walk = (child: ViewChild): boolean => {
    if (typeof child === "string") {
      text += child.trim().length;
      return text <= COMPACT_MAX_TEXT;
    }
    if (!isNode(child)) return true;
    if (++nodes > COMPACT_MAX_NODES) return false;
    const p = child.p ?? {};
    if (child.t === "Rune") {
      if (typeof p.runeTag !== "string" || !COMPACT_RUNE.has(p.runeTag)) return false;
      if (p.scrollX || p.scrollY || p.pin || p.cols || (typeof p.w === "string" && !(child === tree && choiceRow(child))) || typeof p.h === "string") return false;
      if ([p.w, p.h, p.minW, p.minH].some((size) => typeof size === "number" && size > 240)) return false;
      if (p.runeTag === "rich" && Array.isArray(p.items)) {
        for (const run of p.items) {
          const part = run && typeof run === "object" ? run.text : run;
          if (typeof part === "string" || typeof part === "number") text += String(part).length;
          if (text > COMPACT_MAX_TEXT) return false;
        }
      }
    } else if (!COMPACT_LEAVES.has(child.t) && !COMPACT_LAYOUT.has(child.t)) return false;
    if (viewGrow(p.grow) !== undefined || p.width === "full" || p.width === "100%" || (typeof p.justify === "string" && SPREADS.has(p.justify))) return false;
    if (child.t !== "Rune" && typeof p.label === "string") text += p.label.length;
    return (child.c ?? []).every(walk);
  };
  return walk(tree) && text <= COMPACT_MAX_TEXT;
}

/** A tree of a few fixed-size controls or one figure, with nothing to stretch. */
export const isCompactView = (tree: ViewChild | null): boolean => isNode(tree) && isCompact(tree);

const fitted = new WeakMap<ViewNode, ViewChild>();

// Its own width limits go (it is narrower than they are anyway), and its columns centre what they hold.
const balance = (node: ViewNode): ViewNode => {
  const { width: _w, maxWidth: _m, minWidth: _n, ...p } = node.p ?? {};
  if (node.t === "Column" && p.align === undefined) p.align = "center";
  return { ...node, p, ...(node.c ? { c: node.c.map((child) => (isNode(child) ? balance(child) : child)) } : {}) };
};

// The reply bubble bounds the view, so a width limit on its outer column (written for a page) goes and the content fills the bubble.
const unbound = (node: ViewNode, depth: number): ViewNode | null => {
  if (!LAYOUT_TYPES.has(node.t)) return null;
  if (limitsWidth(node)) {
    const { width: _w, maxWidth: _m, ...p } = node.p ?? {};
    return { ...node, p };
  }
  if (depth >= MAX_DEPTH || !isWrapper(node)) return null;
  const children = node.c ?? [];
  const at = children.findIndex(isNode);
  const inner = at >= 0 ? unbound(children[at] as ViewNode, depth + 1) : null;
  if (!inner) return null;
  const c = children.slice();
  c[at] = inner;
  return { ...node, c };
};

/**
 * A view drawn in a reply fills the bubble's width; a small one that can't sensibly stretch (a couple of buttons, one
 * figure) sits centred in it rather than at its left edge.
 */
export function fitReplyView(tree: ViewChild | null): ViewChild | null {
  if (!isNode(tree)) return tree;
  const cached = fitted.get(tree);
  if (cached) return cached;
  if (tree.t === "Rune") {
    // The bubble sizes itself from the tree. A page-style root must not force it to fill its height cap.
    const p = tree.p ?? {};
    const compact = isCompact(tree);
    const hug = compact && choiceRow(tree);
    const fillHeight = p.h === "full" || p.h === "100%";
    const root = p.grow || fillHeight || hug
      ? { ...tree, p: { ...p, grow: undefined, h: fillHeight ? undefined : p.h, w: hug ? undefined : p.w } }
      : tree;
    const out: ViewNode = compact ? { t: "Rune", p: { runeTag: "col", align: "center" }, c: [root] } : root;
    fitted.set(tree, out);
    return out;
  }
  const out: ViewChild = isCompact(tree) ? { t: "Column", p: { align: "center" }, c: [balance(tree)] } : (unbound(tree, 0) ?? tree);
  fitted.set(tree, out);
  return out;
}

const BOXES = new Set(["row", "col", "box"]);
const WORD_ROOM = 72;

const saidBy = (node: ViewNode): string => (node.c ?? []).map((child) => (typeof child === "string" ? child : isNode(child) ? saidBy(child) : "")).join(" ");

const holds = (node: ViewNode, test: (node: ViewNode) => boolean): boolean => (node.c ?? []).some((child) => isNode(child) && (test(child) || holds(child, test)));

const isWords = (node: ViewNode): boolean => node.p?.runeTag === "text" || node.p?.runeTag === "rich";

/** The room the longest word in a slice needs, so a narrow one never breaks it letter by letter. */
const wordRoom = (node: ViewNode): number =>
  Math.min(
    WORD_ROOM,
    Math.max(
      0,
      ...(node.c ?? []).map((child) => {
        if (!isNode(child)) return 0;
        if (child.p?.runeTag !== "text") return BOXES.has(String(child.p?.runeTag)) ? wordRoom(child) : 0;
        const size = typeof child.p.size === "number" ? child.p.size : 15;
        return Math.ceil(Math.max(0, ...saidBy(child).split(/\s+/u).map((word) => word.length)) * size * 0.64);
      }),
    ),
  );

/**
 * A sketch is written without seeing how its words wrap on a phone: a fixed height around words is the least it takes
 * rather than a limit they spill over, and a slice sized by its share still fits its longest word. A box that places
 * its children itself (pins, a vector) keeps its size.
 */
function giveWordsRoom(node: ViewNode): ViewNode {
  const { runeTag } = node.p ?? {};
  if (node.t !== "Rune" || !BOXES.has(String(runeTag)) || !holds(node, isWords)) return node;
  const p = { ...node.p };
  const placed = holds(node, (child) => child.p?.pin != null || child.p?.runeTag === "vector");
  if (typeof p.h === "number" && !placed) {
    p.minH = Math.max(p.h, typeof p.minH === "number" ? p.minH : 0);
    delete p.h;
  }
  if (p.w === 0 && p.grow && p.minW === undefined) p.minW = wordRoom(node);
  return { ...node, p, c: (node.c ?? []).map((child) => (isNode(child) ? giveWordsRoom(child) : child)) };
}

/** An outer box written without a width takes the text column's, or its longest line would run past the bubble. */
function boundWidth(node: ViewNode): ViewNode {
  const p = node.p ?? {};
  if (node.t !== "Rune" || !BOXES.has(String(p.runeTag)) || isCompact(node) || (p.w !== undefined && p.w !== "full") || p.pin) return node;
  const only = (node.c ?? []).filter((child) => typeof child !== "string" || child.trim());
  const inner = only.length === 1 && isNode(only[0]) ? boundWidth(only[0]) : null;
  return { ...node, p: { ...p, w: "full" }, ...(inner ? { c: [inner] } : {}) };
}
const INSETS = ["pad", "px", "py", "pt", "pr", "pb", "pl", "m", "mx", "my", "mt", "mr", "mb", "ml"] as const;
const SURFACES = ["fill", "border", "borderWidth", "outline", "outlineWidth", "shadow", "gradient", "hover", "press"] as const;
const flowed = new WeakMap<ViewNode, ViewNode>();

/**
 * A part drawn between a reply's paragraphs stands in the text's own column: a root that only pads (nothing painted
 * behind it) loses its inset, and one written for a page its height.
 */
export function fitDrawnPart(part: ViewNode): ViewNode {
  const cached = flowed.get(part);
  if (cached) return cached;
  const c = (part.c ?? []).map((child) => {
    if (!isNode(child) || child.t !== "Rune") return child;
    const p = { ...child.p };
    delete p.grow;
    if (p.h === "full" || p.h === "100%") delete p.h;
    if (p.runeTag !== "glass" && !child.h && !SURFACES.some((key) => p[key] != null && p[key] !== false)) for (const key of INSETS) delete p[key];
    return giveWordsRoom(boundWidth({ ...child, p }));
  });
  const out = { ...part, c };
  flowed.set(part, out);
  return out;
}

/** Whether every element of a drawn part is something small (see isCompactView). */
export const isCompactPart = (part: ViewNode): boolean => (part.c ?? []).every((child) => typeof child === "string" || isCompactView(child));