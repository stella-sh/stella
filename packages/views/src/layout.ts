// How a surface places a view whose content is narrower than the surface: views are written
// narrow-first (one column, `maxWidth` around 640), and a chat card or the panel can be wider, so
// the column sits in the middle rather than against the left edge. A view that fills the width is
// left as it is. Pure, shared by every renderer.
import type { ViewChild, ViewNode } from "./protocol";

/** The prop a renderer reads to centre a node in its parent's width (set only by `centreViewContent`). */
export const VIEW_CENTRE_PROP = "$centre";

/** A node's `grow` as its share of the free room: `grow` written alone (`true`) is a share of 1, a number is that share, anything else none. */
export const viewGrow = (value: unknown): number | undefined => (typeof value === "number" ? value : value === true ? 1 : undefined);

const isNode = (child: ViewChild | null | undefined): child is ViewNode => typeof child === "object" && child !== null;

/** A width that leaves room beside it: points, "fit", or a percentage under 100. */
const narrows = (value: unknown): boolean =>
  typeof value === "number" || value === "fit" || (typeof value === "string" && /^\d+(\.\d+)?%$/u.test(value) && parseFloat(value) < 100);

const limitsWidth = (node: ViewNode): boolean => narrows(node.p?.maxWidth) || narrows(node.p?.width);

/** A plain vertical wrapper (no width of its own, nothing beside its one child) the content column sits in. */
const isWrapper = (node: ViewNode): boolean => {
  if (node.t !== "Column" && !(node.t === "Scroll" && !node.p?.horizontal)) return false;
  const align = node.p?.align;
  if (align !== undefined && align !== "stretch" && align !== "center") return false;
  return (node.c ?? []).filter((child) => !(typeof child === "string" && !child.trim())).length === 1;
};

const LAYOUT_TYPES = new Set(["Column", "Row", "Grid", "Stack", "Scroll", "Pressable"]);
const MAX_DEPTH = 4;

const centred = new WeakMap<ViewNode, ViewChild>();

/**
 * The tree with its content column marked to sit centred: the root, or the first node down a chain
 * of plain wrappers (a Column or Scroll holding just it), that limits its own width. The marked node
 * keeps its width rule (and fills up to its `maxWidth` when it has no width), and every other node
 * is the same object as before, so renderers' memoised subtrees stay as they are.
 */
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
const COMPACT_LAYOUT = new Set(["Column", "Row", "Stack"]);
const SPREADS = new Set(["between", "around", "evenly", "space-between", "space-around", "space-evenly"]);
const COMPACT_MAX_NODES = 12;
const COMPACT_MAX_TEXT = 80;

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
    if (!COMPACT_LEAVES.has(child.t) && !COMPACT_LAYOUT.has(child.t)) return false;
    const p = child.p ?? {};
    if (viewGrow(p.grow) !== undefined || p.width === "full" || p.width === "100%" || (typeof p.justify === "string" && SPREADS.has(p.justify))) return false;
    if (typeof p.label === "string") text += p.label.length;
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
  const out: ViewChild = isCompact(tree) ? { t: "Column", p: { align: "center" }, c: [balance(tree)] } : (unbound(tree, 0) ?? tree);
  fitted.set(tree, out);
  return out;
}
