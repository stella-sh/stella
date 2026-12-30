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

// A row of choices can use the whole line, but doesn't require it: where the least its parts take is small, a small
// bubble holds it. (Any wider and that bubble, narrower than a full one, wouldn't, and the row would be laid out again for it, and back.)
const choiceRow = (node: ViewNode): boolean => {
  const p = node.p ?? {}, parts = node.c ?? [];
  if (p.runeTag !== "row" || p.w !== "full" || parts.length === 0 || !parts.every((part) => isNode(part) && part.t === "Rune" && part.h?.onPress !== undefined)) return false;
  const least = (parts as ViewNode[]).map((part) => part.p?.minW);
  return least.every((w) => typeof w === "number")
    ? (least as number[]).reduce((sum, w) => sum + w, 0) + (typeof p.gap === "number" ? p.gap : 0) * (parts.length - 1) <= 240
    : p.wrap === true;
};

function isCompact(tree: ViewNode, drawn = false): boolean {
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
      if (p.scrollX || p.scrollY || p.pin || p.cols || (typeof p.w === "string" && !(child === tree && (choiceRow(child) || (drawn && isButton({ ...child, p: { ...p, w: undefined } }))))) || typeof p.h === "string") return false;
      if ([p.w, p.h, p.minW, p.minH].some((size) => typeof size === "number" && size > 240)) return false;
      if (p.runeTag === "rich" && Array.isArray(p.items)) {
        for (const run of p.items) {
          const part = run && typeof run === "object" ? run.text : run;
          if (typeof part === "string" || typeof part === "number") text += String(part).length;
          if (text > COMPACT_MAX_TEXT) return false;
        }
      }
    } else if (!COMPACT_LEAVES.has(child.t) && !COMPACT_LAYOUT.has(child.t)) return false;
    if ((viewGrow(p.grow) !== undefined && !(choiceRow(tree) && tree.c!.includes(child))) || p.width === "full" || p.width === "100%" || (typeof p.justify === "string" && SPREADS.has(p.justify))) return false;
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
 * figure) sits centred in it rather than at its left edge. `room` is the bubble's width, where it is known.
 */
export function fitReplyView(source: ViewChild | null, room = 0): ViewChild | null {
  if (!isNode(source)) return source;
  const cached = fitted.get(source);
  if (cached?.room === room) return cached.out;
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
    const out: ViewNode = compact ? { t: "Rune", p: { runeTag: "col", align: "center" }, c: [root] } : room > 0 ? placeDrawings(root, room, true) : root;
    fitted.set(source, { room, out });
    return out;
  }
  const out: ViewChild = isCompact(tree) ? { t: "Column", p: { align: "center" }, c: [balance(tree)] } : (unbound(tree, 0) ?? tree);
  fitted.set(source, { room, out });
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
function giveWordsRoom(node: ViewNode, across = false): ViewNode {
  const { runeTag } = node.p ?? {};
  if (node.t !== "Rune" || !BOXES.has(String(runeTag)) || isDot(node.p ?? {}) || !holds(node, isWords)) return node;
  const p = { ...node.p };
  const placed = holds(node, (child) => child.p?.pin != null || child.p?.runeTag === "vector" || child.p?.runeTag === "picture");
  // A row of natural-width cards must break between cards before its last one leaves
  // the bubble. A card too wide even on its own line can shrink and reflow its words.
  const row = runeTag !== "col" && !p.scrollX && !p.cols && !placed;
  if (across && !placed && !p.pin) p.shrink = true;
  if (row && flowingIn(node).filter((child) => isWords(child) || holds(child, isWords)).length > 1) p.wrap = true;
  if (typeof p.h === "number" && !placed) {
    p.minH = Math.max(p.h, typeof p.minH === "number" ? p.minH : 0);
    delete p.h;
  }
  if (p.w === 0 && p.grow && p.minW === undefined) p.minW = wordRoom(node);
  return { ...node, p, c: (node.c ?? []).map((child) => (isNode(child) ? giveWordsRoom(child, row) : child)) };
}

/** An outer box written without a width takes the text column's, or its longest line would run past the bubble. */
function boundWidth(node: ViewNode): ViewNode {
  const p = node.p ?? {};
  if (node.t !== "Rune" || !BOXES.has(String(p.runeTag)) || isCompact(node) || (p.w !== undefined && p.w !== "full") || p.pin) return node;
  const only = (node.c ?? []).filter((child) => typeof child !== "string" || child.trim());
  const inner = only.length === 1 && isNode(only[0]) ? boundWidth(only[0]) : null;
  return { ...node, p: { ...p, w: "full" }, ...(inner ? { c: [inner] } : {}) };
}

/** The surfaces of the controls (runtime/rune-controls.js), and what they mark good, watch and bad with. */
const CALM = {
  light: { fill: "#ffffffa6", good: "#23824f", warn: "#a5650a", bad: "#cb3a3f" },
  dark: { fill: "#ffffff0f", good: "#5fcb92", warn: "#e8b25c", bad: "#ff8078" },
};
const PANEL_GAP = 8;

/** What a see-through hex tint says by its hue: green good, orange or yellow watch, red bad; others nothing. Null: not a tint. */
function tintOf(fill: unknown): { tone?: "good" | "warn" | "bad" } | null {
  if (typeof fill !== "string") return null;
  if (fill === "hover") return {};
  const hex = /^#([\da-f]{2})([\da-f]{2})([\da-f]{2})([\da-f]{2})$/iu.exec(fill)?.slice(1).map((part) => parseInt(part, 16));
  if (!hex || hex[3]! > 0xb0 || hex[3]! < 8) return null;
  const [r, g, b] = hex as [number, number, number, number];
  const high = Math.max(r, g, b), spread = high - Math.min(r, g, b);
  if (spread < 40) return {};
  const hue = ((high === r ? (g - b) / spread : high === g ? 2 + (b - r) / spread : 4 + (r - g) / spread) * 60 + 360) % 360;
  return hue < 15 || hue >= 340 ? { tone: "bad" } : hue < 70 ? { tone: "warn" } : hue < 175 ? { tone: "good" } : {};
}

// A numbered dot or a key's swatch is a mark, however small its words.
const isDot = (p: Record<string, unknown>): boolean => typeof p.w === "number" && typeof p.h === "number" && p.w <= 40 && p.h <= 40;

// The phone palettes models reach for, in the controls' own marks.
const MARKS: Record<string, string> = { "#34c759": "#3aa374", "#22c55e": "#3aa374", "#ffcc00": "#e2a43f", "#ff9500": "#e2a43f", "#f59e0b": "#e2a43f", "#ff3b30": "#e35d61", "#ef4444": "#e35d61", "#007aff": "#4878db", "#3b82f6": "#4878db", "#8e8e93": "#a3a5b0" };
const markFill = (fill: unknown): unknown => (typeof fill === "string" ? (MARKS[fill.slice(0, 7).toLowerCase()] ?? fill.slice(0, 7)) + fill.slice(7) : fill);

// On a dark bubble a pale grey track or key glares; there it is the same quiet grey it is on a light one.
const QUIET_DARK = "#ffffff30";
function isPaleGrey(fill: unknown): boolean {
  const hex = typeof fill === "string" ? /^#([\da-f]{2})([\da-f]{2})([\da-f]{2})$/iu.exec(fill)?.slice(1).map((part) => parseInt(part, 16)) : undefined;
  if (!hex) return false;
  const high = Math.max(...hex);
  return high - Math.min(...hex) < 20 && high >= 0xb8 && high < 0xfa;
}

const setsColor = (node: ViewNode): boolean => isWords(node) && node.p?.color !== undefined;

/** Paths written as in SVG say fill:"none" for no fill, which is not a colour the renderer can read. */
function plainPaths(paths: unknown, dark: boolean): unknown {
  if (!Array.isArray(paths)) return paths;
  return paths.map((path) => {
    if (typeof path !== "object" || path === null) return path;
    const kept = Object.entries(path).filter(([key, value]) => !((key === "fill" || key === "stroke") && (value === "none" || value === "transparent")));
    return Object.fromEntries(kept.map(([key, value]) => [key, dark && key === "fill" && isPaleGrey(value) ? QUIET_DARK : value]));
  });
}

/** A box whose children are placed by the pixel: a picture, a line chart, a sketch with its labels pinned. */
const isDrawing = (node: ViewNode): boolean => {
  const p = node.p ?? {};
  if (p.runeTag === "vector" || p.runeTag === "picture") return typeof p.w === "number" && typeof p.h === "number";
  return BOXES.has(String(p.runeTag)) && typeof p.w === "number" && typeof p.h === "number" && (node.c ?? []).some((child) => isNode(child) && (child.p?.pin != null || child.p?.runeTag === "vector" || child.p?.runeTag === "picture"));
};

const SCALED = ["w", "h", "minW", "minH", "maxW", "maxH", "radius", "gap", "lineHeight", ...["pad", "px", "py", "pt", "pr", "pb", "pl", "m", "mx", "my", "mt", "mr", "mb", "ml"]];

/** The same drawing at another size, words included. */
function scaled(node: ViewNode, by: number): ViewNode {
  const p = { ...node.p };
  if (p.runeTag === "vector" && !p.viewBox) p.viewBox = [0, 0, p.w, p.h];
  for (const key of SCALED) if (typeof p[key] === "number") p[key] = p[key] * by;
  if (typeof p.size === "number") p.size = Math.max(11, p.size * by);
  if (typeof p.least === "number") p.least /= by;
  if (p.pin && typeof p.pin === "object") p.pin = Object.fromEntries(Object.entries(p.pin).map(([side, at]) => [side, typeof at === "number" ? at * by : at]));
  return { ...node, p, ...(node.c ? { c: node.c.map((child) => (isNode(child) ? scaled(child, by) : child)) } : {}) };
}

const side = (p: Record<string, unknown>, ...keys: string[]): number => keys.map((key) => p[key]).find((value): value is number => typeof value === "number") ?? 0;
const insetsOf = (p: Record<string, unknown>): number => side(p, "pl", "px", "pad") + side(p, "pr", "px", "pad") + 2 * side(p, "borderWidth");
const STAND_ALONE = 200;

/**
 * Drawings keep to the room they are in: one wider than it (a picture in a padded group, two side by side) is drawn
 * smaller, and one narrower than the reply's column stands in its middle rather than against its left edge.
 */
function placeDrawings(node: ViewNode, room: number, alone: boolean): ViewNode {
  const p = node.p ?? {};
  if (node.t !== "Rune" || room < 40) return node;
  if (isDrawing(node)) {
    const w = p.w as number;
    if (w > room + 0.5) return scaled(node, room / w);
    return alone && w < room - 1 && w >= STAND_ALONE ? { t: "Rune", p: { runeTag: "row", w: "full", justify: "center" }, c: [node] } : node;
  }
  if (!BOXES.has(String(p.runeTag)) || !node.c) return node;
  const inner = (typeof p.w === "number" ? Math.min(room, p.w) : room) - insetsOf(p);
  const kids = node.c.filter((child): child is ViewNode => isNode(child) && !child.p?.pin);
  const across = kids.length > 1 && (p.runeTag === "row" || p.runeTag === "box");
  if (!across) return { ...node, c: node.c.map((child) => (isNode(child) && !child.p?.pin ? placeDrawings(child, inner, alone && p.align === undefined) : child)) };
  const drawings = kids.filter(isDrawing), others = kids.filter((child) => !isDrawing(child));
  const free = inner - (typeof p.gap === "number" ? p.gap * (kids.length - 1) : 0) - others.reduce((sum, child) => sum + (typeof child.p?.w === "number" ? child.p.w : 0), 0);
  // Words beside a drawing need room of their own.
  const beside = others.some((child) => typeof child.p?.w !== "number" || child.p.w === 0) ? free * 0.55 : free;
  const asked = drawings.reduce((sum, child) => sum + (child.p!.w as number), 0), by = p.wrap ? 1 : Math.min(1, beside / asked);
  const share = others.length && !drawings.length ? free / others.length : free - asked * by;
  return { ...node, c: node.c.map((child) => (!isNode(child) || child.p?.pin ? child : isDrawing(child) ? placeDrawings(by < 1 ? scaled(child, by) : child, inner, false) : placeDrawings(child, typeof child.p?.w === "number" && child.p.w > 0 ? child.p.w : share, false))) };
}

const BUTTON_TEXT = 40;
/** A button she wrote herself: a small pressable box of words, with no width of its own. */
const isButton = (node: ViewNode): boolean => {
  const p = node.p ?? {}, said = saidBy(node).trim();
  return node.t === "Rune" && BOXES.has(String(p.runeTag)) && node.h?.onPress !== undefined && said.length > 0 && said.length <= BUTTON_TEXT &&
    p.grow === undefined && p.pin === undefined && (p.w === undefined || (typeof p.w === "number" && p.w < STAND_ALONE)) && !isDrawing(node) && !holds(node, (child) => child.h?.onPress !== undefined || isDrawing(child));
};

/** Buttons take the column's width, alone or as equal parts of it, or one under another where they don't fit in a row. */
function spreadButtons(node: ViewNode, room: number, depth = 0): ViewNode {
  const p = node.p ?? {};
  const wide = (button: ViewNode, more: Record<string, unknown>): ViewNode => {
    const { w: _w, minW: _m, center: _c, ...rest } = button.p ?? {};
    const across = rest.runeTag !== "col";
    return { ...button, p: { minH: 44, pressScale: 0.98, ...rest, ...(rest.runeTag === "box" ? { center: true } : across ? { justify: "center", align: rest.align ?? "center" } : { align: rest.align ?? "center" }), ...more } };
  };
  if (isButton(node)) return wide(node, { w: "full" });
  if (!BOXES.has(String(p.runeTag)) || isDrawing(node) || node.h?.onPress || !node.c) return node;
  const kids = node.c.filter((child): child is ViewNode => isNode(child));
  if (p.runeTag !== "col" && kids.length > 1) {
    if (!kids.every(isButton)) return node;
    const gap = typeof p.gap === "number" ? Math.max(6, p.gap) : 8, least = Math.ceil(Math.max(...kids.map((child) => saidBy(child).trim().length)) * 8.1) + 28;
    const { wrap: _w, justify: _j, ...rest } = p;
    return least * kids.length + gap * (kids.length - 1) <= room + 1
      ? { ...node, p: { ...rest, w: "full", gap }, c: kids.map((child) => wide(child, { grow: 1, minW: least })) }
      : { ...node, p: { ...rest, runeTag: "col", w: "full", gap, align: undefined }, c: kids.map((child) => wide(child, { w: "full" })) };
  }
  return depth < 3 ? { ...node, c: node.c.map((child) => (isNode(child) ? spreadButtons(child, room - insetsOf(p), depth + 1) : child)) } : node;
}

/** A box of a page's fixed width fills the column instead, so its edges are the text's. */
function fillsColumn(node: ViewNode): ViewNode {
  const p = node.p ?? {};
  if (!BOXES.has(String(p.runeTag)) || isDrawing(node) || p.pin) return node;
  const fixed = (value: unknown) => typeof value === "number" && value >= STAND_ALONE;
  if (!fixed(p.w) && !fixed(p.maxW)) return node;
  const { w, maxW, ...rest } = p;
  return { ...node, p: { ...rest, w: "full", ...(fixed(maxW) || maxW === undefined ? {} : { maxW }), ...(fixed(w) || w === undefined ? {} : { w }) } };
}
/** An empty box used as a space between two things in a row: the space, not its size, is what was meant. */
const isGap = (node: ViewNode): boolean => {
  const p = node.p ?? {};
  return node.t === "Rune" && p.runeTag === "box" && !node.c?.length && typeof p.w === "number" && p.w >= 40 && typeof p.h === "number" && p.h <= 2 && !SURFACES.some((key) => p[key] != null);
};

/** Labels pinned along one line keep clear of each other: one that would run into the next wraps before it. */
function clearLabels(children: ViewChild[]): ViewChild[] {
  const spot = (child: ViewChild) => {
    if (!isNode(child) || child.p?.runeTag !== "text") return null;
    const pin = child.p.pin as { left?: unknown; top?: unknown } | undefined;
    return typeof pin?.left === "number" && typeof pin.top === "number" ? { left: pin.left, top: pin.top } : null;
  };
  return children.map((child) => {
    const at = spot(child);
    if (!at || !isNode(child) || child.p?.w !== undefined || child.p?.maxW !== undefined) return child;
    // One word has nowhere to break but inside itself.
    if (!/\s/u.test(saidBy(child).trim())) return { ...child, p: { ...child.p, noWrap: true } };
    const size = typeof child.p?.size === "number" ? child.p.size : 15;
    const nexts = children.map(spot).filter((next) => next && next.left > at.left && Math.abs(next.top - at.top) < size).map((next) => next!.left);
    const room = Math.min(...nexts) - at.left - 6;
    if (saidBy(child).length * size * 0.54 <= room || room < wordRoom({ ...child, c: [child] })) return child;
    return { ...child, p: { ...child.p, w: room } };
  });
}

/** What a control's buttons sit on (a switch, a stepper, a list to pick from): its first and last pieces are pressed. */
const isGround = (node: ViewNode): boolean => {
  const kids = (node.c ?? []).filter(isNode);
  return kids.length > 1 && kids[0]!.h?.onPress !== undefined && kids.at(-1)!.h?.onPress !== undefined;
};

const isPanel = (node: ViewNode): boolean =>
  node.t === "Rune" && BOXES.has(String(node.p?.runeTag)) && !node.h && !node.p?.pin && !isDot(node.p ?? {}) && !isGround(node) && tintOf(node.p?.fill) !== null && holds(node, isWords);

const wordsIn = (node: ViewNode): number => (node.c ?? []).reduce((n, child) => n + (isNode(child) ? (isWords(child) ? 1 : wordsIn(child)) : 0), 0);

/**
 * Words packed into tinted boxes read as badges. A tint behind words becomes the controls' neutral card, with room
 * around the words; what its colour said moves to its first line. Marks (a bar, a dot, a solid fill) stay as written.
 */
function calmBoxes(node: ViewNode, dark: boolean, nested = false): ViewNode {
  if (node.t !== "Rune") return node;
  const p = { ...node.p };
  const look = dark ? CALM.dark : CALM.light;
  if (isWords(node)) {
    if (typeof p.size === "number" && p.size < 12.5) p.size = 13;
    if (p.color === undefined && typeof p.opacity === "number" && p.opacity >= 0.4 && p.opacity < 0.85) {
      p.color = "text-secondary";
      delete p.opacity;
    }
    return { ...node, p };
  }
  if (p.runeTag === "vector") return { ...node, p: { ...p, paths: plainPaths(p.paths, dark) } };
  if (!BOXES.has(String(p.runeTag))) return node;
  const panel = isPanel(node);
  let c = (node.c ?? []).map((child) => (isNode(child) ? calmBoxes(child, dark, nested || panel) : child));
  if ((node.c ?? []).filter((child) => isNode(child) && isPanel(child)).length > 1 && (typeof p.gap !== "number" || p.gap < PANEL_GAP)) p.gap = PANEL_GAP;
  if (panel) {
    const tone = tintOf(p.fill)!.tone;
    const inset = (...keys: string[]) => keys.map((key) => p[key]).find((value): value is number => typeof value === "number") ?? 0;
    p.px = Math.max(nested ? 10 : 14, inset("px", "pl", "pad"));
    p.py = Math.max(nested ? 8 : 11, inset("py", "pt", "pad"));
    for (const key of ["pad", "pl", "pr", "pt", "pb"]) delete p[key];
    if (typeof p.radius !== "number" || p.radius < 10) p.radius = nested ? 10 : 14;
    p.fill = look.fill;
    p.border = "separator";
    p.borderWidth = 1;
    if (p.center && wordsIn(node) > 1) {
      delete p.center;
      p.justify = "center";
      if (p.runeTag === "row") p.align = "center";
    }
    if (tone) c = tintFirst(c, look[tone]);
  } else if (dark && isPaleGrey(p.fill) && !holds(node, setsColor)) p.fill = QUIET_DARK;
  else if (p.fill !== undefined) p.fill = markFill(p.fill);
  c = clearLabels(c);
  if (p.runeTag === "row") c = c.map((child) => (isNode(child) && isGap(child) ? { ...child, p: { ...child.p, w: 0, grow: 1 } } : child));
  return { ...node, p, ...(node.c ? { c } : {}) };
}

/** Colours the first line of words, and an icon before it, unless they have a colour of their own. */
function tintFirst(children: ViewChild[], color: string): ViewChild[] {
  let done = false;
  const walk = (child: ViewChild): ViewChild => {
    if (done || !isNode(child)) return child;
    const words = isWords(child);
    if (words || child.p?.runeTag === "icon") {
      done = words;
      return child.p?.color === undefined ? { ...child, p: { ...child.p, color } } : child;
    }
    return child.c ? { ...child, c: child.c.map(walk) } : child;
  };
  return children.map(walk);
}
const INSETS = ["pad", "px", "py", "pt", "pr", "pb", "pl", "m", "mx", "my", "mt", "mr", "mb", "ml"] as const;
const SURFACES = ["fill", "border", "borderWidth", "outline", "outlineWidth", "shadow", "gradient", "hover", "press"] as const;
const flowed = { light: new WeakMap<ViewNode, { room: number; out: ViewNode }>(), dark: new WeakMap<ViewNode, { room: number; out: ViewNode }>() };

/**
 * A part drawn between a reply's paragraphs stands in the text's own column: a root that only pads (nothing painted
 * behind it) loses its inset, and one written for a page its height and its width. `room` is that column's width.
 */
export function fitDrawnPart(part: ViewNode, dark = false, room = 0): ViewNode {
  const seen = dark ? flowed.dark : flowed.light;
  const cached = seen.get(part);
  if (cached?.room === room) return cached.out;
  const c = (part.c ?? []).map((child) => {
    if (!isNode(child) || child.t !== "Rune") return child;
    const whole = stackBoxes(openScrolls(child));
    const p = { ...whole.p };
    delete p.grow;
    if (p.h === "full" || p.h === "100%") delete p.h;
    if (p.runeTag !== "glass" && !child.h && !SURFACES.some((key) => p[key] != null && p[key] !== false)) for (const key of INSETS) delete p[key];
    const calm = calmBoxes(giveWordsRoom(fillsColumn(boundWidth({ ...whole, p }))), dark);
    return room > 0 ? placeDrawings(spreadButtons(calm, room), room, true) : calm;
  });
  const out = { ...part, c };
  seen.set(part, { room, out });
  return out;
}

/** Whether every element of a drawn part is something small (see isCompactView). */
export const isCompactPart = (part: ViewNode): boolean => (part.c ?? []).every((child) => typeof child === "string" || (isNode(child) && isCompact(child, true)));

/** Whether a drawn part ends in something with an edge of its own (a button, a card, a picture) rather than words, so it needs the bubble's side margin under it too. */
export const endsSolid = (part: ViewNode): boolean => {
  const kids = (part.c ?? []).filter((child): child is ViewNode => isNode(child) && !child.p?.pin);
  if (part.t === "Rune" && (part.p?.fill != null || part.p?.runeTag === "vector" || isDrawing(part))) return true;
  return kids.length > 0 && (part.p?.runeTag === "row" ? kids.every(endsSolid) : endsSolid(kids.at(-1)!));
};
