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

const fitted = new WeakMap<ViewNode, { room: number; out: ViewChild }>();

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

const boxes = new WeakMap<ViewNode, { room: number; out: ViewNode; flexible: boolean }>();
const points = (value: unknown): number => typeof value === "number" ? value : 0;
const full = (w: unknown): boolean => w === "full" || w === "100%";
const flowingIn = (node: ViewNode): ViewNode[] => (node.c ?? []).filter((child): child is ViewNode => isNode(child) && !child.p?.pin);

/** Whether a node takes all the width it is given: it says so, or it is a plain box or column around something that does. */
const takesLine = (node: ViewNode): boolean =>
  full(node.p?.w) || (node.p?.w === undefined && (node.p?.runeTag === "box" || node.p?.runeTag === "col") && flowingIn(node).some(takesLine));

/**
 * A Rune box is a row. Stack full-line children, and let other rows break between items before squeezing one
 * oversized item. Bound each child by its own parent's content width (after padding), not the chat viewport:
 * a column in a box would otherwise take its longest unwrapped line. Pins and horizontal scrollers place their
 * own content. Keeping the constraints relative lets the engine reflow on resize without a second JS layout.
 */
const fitBoxes = (node: ViewNode, room: number): ViewNode => {
  if (node.t !== "Rune" || node.p?.pin) return node;
  const p = node.p ?? {};
  const cached = boxes.get(node);
  if (cached?.room === room) return cached.out;
  const kids = flowingIn(node);
  const stack = p.runeTag === "box" && !p.scrollX && !p.wrap && !p.cols && kids.length > 1 && kids.some(takesLine);
  const across = !stack && !p.scrollX && !p.cols && (p.runeTag === "row" || p.runeTag === "box");
  const props: Record<string, unknown> = { ...p, maxW: p.maxW ?? "full" };
  // A numeric minimum beats maxW in flex layout. Cap explicit sizes that can't be expressed relative to
  // the parent, including artwork whose original coordinate system must survive the resize.
  const margin = points(p.ml ?? p.mx ?? p.m) + points(p.mr ?? p.mx ?? p.m);
  const limit = Math.max(1, room - margin);
  if (points(p.minW) > limit) props.minW = limit;
  if (points(p.maxW) > limit) props.maxW = "full";
  if (p.runeTag === "icon" && points(p.size) > limit) props.size = limit;
  if (typeof p.w === "number" && p.w > limit) {
    props.w = limit;
    if ((p.runeTag === "vector" || p.runeTag === "video" || p.runeTag === "image") && typeof p.h === "number") {
      if (p.runeTag === "vector") props.viewBox ??= [0, 0, p.w, p.h];
      props.h = Math.max(1, p.h * limit / p.w);
    }
  }
  const inset = points(p.pl ?? p.px ?? p.pad) + points(p.pr ?? p.px ?? p.pad) + 2 * points(p.borderWidth);
  const width = typeof p.w === "string" && p.w.endsWith("%") ? limit * parseFloat(p.w) / 100 : points(p.w);
  const inner = Math.max(1, Math.min(limit, width || limit, points(p.maxW) || limit) - inset);
  if (stack) {
    props.runeTag = "col";
    props.gap = typeof p.gap === "number" && p.gap >= 8 ? p.gap : 12;
  } else if (across && kids.length > 1) props.wrap = true;
  const words = p.runeTag === "text" || p.runeTag === "rich";
  if (words && !p.truncate && !p.fadeOut) {
    delete props.noWrap;
    delete props.wrap;
  }
  let flexible = words || (across && kids.length > 1);
  const c = p.scrollX ? node.c : node.c?.map((child) => {
    if (!isNode(child) || child.p?.pin) return child;
    const next = fitBoxes(child, inner);
    if (boxes.get(child)?.flexible) flexible = true;
    if (stack && !full(child.p?.w) && takesLine(child)) return { ...next, p: { ...next.p, w: "full" } };
    return across ? { ...next, p: { ...next.p, shrink: true } } : next;
  });
  // Fixed heights around flowing text or wrapped rows must grow with their lines, not cover the next item.
  const out = { ...node, p: props, c };
  const result = flexible && typeof p.h === "number" ? heightless(out, c) : out;
  boxes.set(node, { room, out: result, flexible });
  return result;
};

/**
 * A view drawn in a reply fills the bubble's width; a small one that can't sensibly stretch (a couple of buttons, one
 * figure) sits centred in it rather than at its left edge.
 */
export function fitReplyView(source: ViewChild | null, room = 0): ViewChild | null {
  if (!isNode(source)) return source;
  const cached = fitted.get(source);
  if (cached?.room === room) return cached.out;
  const tree = fitBoxes(openScrolls(source), room > 0 ? room : Infinity);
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
    fitted.set(source, { room, out });
    return out;
  }
  const out: ViewChild = isCompact(tree) ? { t: "Column", p: { align: "center" }, c: [balance(tree)] } : (unbound(tree, 0) ?? tree);
  fitted.set(source, { room, out });
  return out;
}
