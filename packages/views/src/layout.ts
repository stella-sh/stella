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

const opened = new WeakMap<ViewNode, ViewNode>();

/** A node without the height that held a scroller in it: a set height becomes the least it takes. */
const heightless = (node: ViewNode, c: ViewNode["c"]): ViewNode => {
  if (node.t === "Rune") {
    const { h, maxH: _m, ...p } = node.p ?? {};
    return { ...node, p: typeof h === "number" ? { ...p, minH: typeof p.minH === "number" ? Math.max(p.minH, h) : h } : p, ...(c ? { c } : {}) };
  }
  const { height, maxHeight: _m, ...p } = node.p ?? {};
  return { ...node, p: typeof height === "number" ? { ...p, minHeight: typeof p.minHeight === "number" ? Math.max(p.minHeight, height) : height } : p, ...(c ? { c } : {}) };
};

/**
 * What a reply draws is part of its text, and the chat scrolls: nothing in it scrolls up and down inside itself. Such a
 * box stands at its content's height, as do the boxes around it; one that scrolls sideways still does.
 */
const openScrolls = (node: ViewNode): ViewNode => {
  const seen = opened.get(node);
  if (seen) return seen;
  let out = node;
  // Something pinned to a box's edges takes that box's size, whatever it holds.
  if (!node.p?.pin) {
    let held = false;
    const c = node.c?.map((child) => {
      if (!isNode(child)) return child;
      const next = openScrolls(child);
      if (next !== child) held = true;
      return next;
    });
    if (held) out = heightless(node, c);
    const p = node.p ?? {};
    if (node.t === "Rune" && p.scrollY === true) {
      const { h: _h, maxH: _m, scrollY: _y, stickBottom: _s, ...rest } = p;
      out = { ...out, p: rest };
    } else if (node.t === "Scroll" && !p.horizontal) {
      const { height: _h, maxHeight: _m, grow: _g, stickToBottom: _s, ...rest } = p;
      out = { ...out, t: "Column", p: rest };
    } else if (node.t === "List" && (p.height !== undefined || viewGrow(p.grow) !== undefined)) {
      const { height: _h, grow: _g, ...rest } = p;
      out = { ...out, p: rest };
    } else if (node.t === "Table" && p.maxHeight !== undefined) {
      const { maxHeight: _m, ...rest } = p;
      out = { ...out, p: rest };
    }
  }
  opened.set(node, out);
  return out;
};

const stacks = new WeakMap<ViewNode, ViewNode>();
const full = (w: unknown): boolean => w === "full" || w === "100%";
const flowingIn = (node: ViewNode): ViewNode[] => (node.c ?? []).filter((child): child is ViewNode => isNode(child) && !child.p?.pin);

/** Whether a node takes all the width it is given: it says so, or it is a plain box or column around something that does. */
const takesLine = (node: ViewNode): boolean =>
  full(node.p?.w) || (node.p?.w === undefined && (node.p?.runeTag === "box" || node.p?.runeTag === "col") && flowingIn(node).some(takesLine));

/**
 * A plain box lays its children side by side, so one as wide as the reply (a slider, cards, a chart) pushes the next
 * off the edge. In a reply such a box is a column. One made to scroll sideways, to wrap or as a grid stays as written.
 */
const stackBoxes = (node: ViewNode): ViewNode => {
  if (node.t !== "Rune" || !node.c) return node;
  const seen = stacks.get(node);
  if (seen) return seen;
  const p = node.p ?? {};
  const kids = flowingIn(node);
  const stack = p.runeTag === "box" && !p.scrollX && !p.wrap && !p.cols && kids.length > 1 && kids.some(takesLine);
  let changed = stack;
  const c = node.c.map((child) => {
    if (!isNode(child)) return child;
    let next = stackBoxes(child);
    if (stack && !child.p?.pin && !full(child.p?.w) && takesLine(child)) next = { ...next, p: { ...next.p, w: "full" } };
    if (next !== child) changed = true;
    return next;
  });
  const out = changed ? { ...node, p: stack ? { ...p, runeTag: "col", gap: typeof p.gap === "number" && p.gap >= 8 ? p.gap : 12 } : p, c } : node;
  stacks.set(node, out);
  return out;
};
/**
 * A view drawn in a reply fills the bubble's width; a small one that can't sensibly stretch (a couple of buttons, one
 * figure) sits centred in it rather than at its left edge.
 */
export function fitReplyView(source: ViewChild | null): ViewChild | null {
  if (!isNode(source)) return source;
  const cached = fitted.get(source);
  if (cached) return cached;
  const tree = stackBoxes(openScrolls(source));
  if (tree.t === "Rune") {
    // The bubble sizes itself from the tree. A page-style root must not force it to fill the room it is told it has.
    const p = tree.p ?? {};
    const compact = isCompact(tree);
    const hug = compact && choiceRow(tree);
    const fillHeight = p.h === "full" || p.h === "100%";
    const root = p.grow || fillHeight || hug
      ? { ...tree, p: { ...p, grow: undefined, h: fillHeight ? undefined : p.h, w: hug ? undefined : p.w } }
      : tree;
    const out: ViewNode = compact ? { t: "Rune", p: { runeTag: "col", align: "center" }, c: [root] } : root;
    fitted.set(source, out);
    return out;
  }
  const out: ViewChild = isCompact(tree) ? { t: "Column", p: { align: "center" }, c: [balance(tree)] } : (unbound(tree, 0) ?? tree);
  fitted.set(source, out);
  return out;
}
