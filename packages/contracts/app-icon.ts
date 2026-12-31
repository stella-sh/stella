// A launcher icon can come from another device. Rebuild the SVG from a small allowlist of
// shapes, colours and local gradients. No scripts, styles, external references or text.
export const APP_ICON_LIMITS = { maxChars: 6000, maxShapes: 40, maxGradients: 12, maxDepth: 4 } as const;
export const APP_ICON_VIEW = 64;

export const APP_ICON_RULES =
  'Optional square SVG icon with viewBox="0 0 64 64". Start with a 64×64 background rect, then a simple, recognizable shape. Only path, rect, circle, ellipse, line, polyline, polygon, g, linearGradient, radialGradient and stop, with hex colours or url(#id) of a gradient in it.';

export type AppIconRead = { svg: string } | { problem: string };

const NUMBER = /^-?(?:\d{1,4}(?:\.\d{0,6})?|\.\d{1,6})$/u;
const PATH = /^[Mm][MmLlHhVvCcSsQqTtAaZz\d\s,.+-]*$/u;
const POINTS = /^[\d\s,.+-]+$/u;
const TRANSFORM = /^(?:\s*(?:translate|scale|rotate|matrix|skewX|skewY)\([\d\s,.+-]+\)\s*,?)+$/u;
const LONG_NUMBER = /\d{5,}(?=[\s,.+\-A-Za-z)]|$)/u;
const COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/iu;
const GRADIENT_REF = /^url\(\s*["']?#([\w-]{1,40})["']?\s*\)$/u;

type Check = (value: string) => boolean;
type Attributes = Readonly<Record<string, Check>>;

const sizes: Check = (value) => NUMBER.test(value);
const drawing = (pattern: RegExp): Check => (value) => pattern.test(value) && !/--/u.test(value) && !LONG_NUMBER.test(value.replace(/\.\d+/gu, "."));
const oneOf = (...values: string[]): Check => (value) => values.includes(value);
const position: Check = (value) => NUMBER.test(value.replace(/%$/u, ""));
const color: Check = (value) => COLOR.test(value) || value === "white" || value === "black";
const paint: Check = (value) => value === "none" || color(value) || GRADIENT_REF.test(value);

const path = drawing(PATH);
const points = drawing(POINTS);
const transform = drawing(TRANSFORM);
const PAINT: Attributes = {
  transform,
  fill: paint,
  stroke: paint,
  opacity: sizes,
  "fill-opacity": sizes,
  "stroke-opacity": sizes,
  "fill-rule": oneOf("nonzero", "evenodd"),
  "stroke-width": sizes,
  "stroke-linecap": oneOf("butt", "round", "square"),
  "stroke-linejoin": oneOf("miter", "round", "bevel"),
};
const SHAPES: Readonly<Record<string, { needs: readonly string[]; attributes: Attributes }>> = {
  path: { needs: ["d"], attributes: { d: path } },
  rect: { needs: ["width", "height"], attributes: { x: sizes, y: sizes, width: sizes, height: sizes, rx: sizes, ry: sizes } },
  circle: { needs: ["r"], attributes: { cx: sizes, cy: sizes, r: sizes } },
  ellipse: { needs: ["rx", "ry"], attributes: { cx: sizes, cy: sizes, rx: sizes, ry: sizes } },
  line: { needs: [], attributes: { x1: sizes, y1: sizes, x2: sizes, y2: sizes } },
  polyline: { needs: ["points"], attributes: { points } },
  polygon: { needs: ["points"], attributes: { points } },
};
const GRADIENT: Attributes = { gradientUnits: oneOf("userSpaceOnUse", "objectBoundingBox"), gradientTransform: transform };
const GRADIENTS: Readonly<Record<string, Attributes>> = {
  linearGradient: { ...GRADIENT, x1: position, y1: position, x2: position, y2: position },
  radialGradient: { ...GRADIENT, cx: position, cy: position, r: position, fx: position, fy: position },
};
const STOP: Attributes = { offset: position, "stop-color": color, "stop-opacity": sizes };
/** Written by drawing tools and meaning nothing here: dropped without a word. Anything else Stella doesn't know is refused. */
const DROPPED = new Set(["id", "xmlns", "version", "width", "height"]);

const TAG = /<(\/?)([A-Za-z][\w:-]*)((?:\s+[\w:-]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>/uy;
const ATTRIBUTE = /([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/gu;

const attributesOf = (text: string): Map<string, string> => {
  const out = new Map<string, string>();
  for (const match of text.matchAll(ATTRIBUTE)) out.set(match[1]!, (match[2] ?? match[3] ?? "").trim().replace(/\s+/gu, " "));
  return out;
};

const own = <T>(record: Readonly<Record<string, T>>, name: string): T | null => (Object.hasOwn(record, name) ? record[name]! : null);

/** Whether a first shape paints the whole square, so the tile Stella cuts has no holes. */
const fillsSquare = (name: string, attributes: Map<string, string>): boolean =>
  name === "rect" &&
  !attributes.has("transform") &&
  Number(attributes.get("x") ?? 0) <= 0 &&
  Number(attributes.get("y") ?? 0) <= 0 &&
  Number(attributes.get("width")) >= APP_ICON_VIEW &&
  Number(attributes.get("height")) >= APP_ICON_VIEW &&
  (attributes.get("fill") ?? "none") !== "none";

/** The icon as Stella draws it, or what is wrong with it. Safe on any text; the result is safe to draw and to keep on one line. */
export function readAppIcon(value: unknown): AppIconRead {
  if (typeof value !== "string" || !value.trim()) return { problem: "it is empty" };
  const text = value.trim();
  if (text.length > APP_ICON_LIMITS.maxChars) return { problem: `it is ${text.length} characters; keep it under ${APP_ICON_LIMITS.maxChars}` };
  let at = 0;
  let shapes = 0;
  let drawn = "";
  let gradients = "";
  let around: string | null = null;
  let closed = false;
  const open: string[] = [];
  /** Gradients by the name the maker gave them; they are drawn as p0, p1, … and only one that is in the icon can be used. */
  const defined = new Map<string, string>();
  const used = new Map<string, string>();
  const nameOf = (id: string): string => {
    let name = used.get(id);
    if (!name) used.set(id, (name = `p${used.size}`));
    return name;
  };
  const written = (tag: string, attributes: Map<string, string>, accepted: Attributes): { text: string } | { problem: string } => {
    let out = "";
    for (const [attribute, given] of attributes) {
      const accepts = own(accepted, attribute);
      if (!accepts) {
        if (DROPPED.has(attribute)) continue;
        return { problem: `<${tag}> can't have ${attribute}` };
      }
      if (!accepts(given)) return { problem: `<${tag}> has a ${attribute} Stella can't read: ${JSON.stringify(given.slice(0, 40))}` };
      const gradient = GRADIENT_REF.exec(given);
      out += ` ${attribute}="${gradient ? `url(#${nameOf(gradient[1]!)})` : given}"`;
    }
    return { text: out };
  };
  while (at < text.length) {
    if (closed) return { problem: "there is something after </svg>" };
    TAG.lastIndex = at;
    const tag = TAG.exec(text);
    if (!tag) {
      const next = /^\s+/u.exec(text.slice(at));
      if (next && open.length > 0) {
        at += next[0].length;
        continue;
      }
      return { problem: `only shapes and gradients belong in it, not ${JSON.stringify(text.slice(at, at + 40))}` };
    }
    at = TAG.lastIndex;
    const [, closing, name, attributeText, selfClosing] = tag as unknown as [string, string, string, string, string];
    const inside = open.at(-1);
    if (closing) {
      if (open.pop() !== name) return { problem: `</${name}> closes nothing` };
      if (name === "g") drawn += "</g>";
      else if (own(GRADIENTS, name)) gradients += `</${name}>`;
      if (open.length === 0) closed = true;
      continue;
    }
    const attributes = attributesOf(attributeText);
    if (inside === undefined) {
      if (name !== "svg") return { problem: "it starts with <svg>" };
      if (attributes.get("viewBox")?.replace(/,/gu, " ") !== `0 0 ${APP_ICON_VIEW} ${APP_ICON_VIEW}`) return { problem: `its viewBox is "0 0 ${APP_ICON_VIEW} ${APP_ICON_VIEW}"` };
      if (selfClosing) return { problem: "it has no shapes" };
      // Paint set on the <svg> itself (fill="none" is common) holds for every shape in it.
      const read = written(name, new Map([...attributes].filter(([attribute]) => attribute !== "transform" && own(PAINT, attribute))), PAINT);
      if ("problem" in read) return read;
      around = read.text || null;
      open.push(name);
      continue;
    }
    const gradient = own(GRADIENTS, name);
    if (inside === "linearGradient" || inside === "radialGradient" || name === "stop") {
      if (name !== "stop" || !(inside === "linearGradient" || inside === "radialGradient")) return { problem: `<${inside}> can't hold <${name}>` };
      const stop = written(name, attributes, STOP);
      if ("problem" in stop) return stop;
      gradients += `<stop${stop.text}/>`;
      if (!selfClosing) open.push(name);
      continue;
    }
    if (inside !== "svg" && inside !== "g" && inside !== "defs") return { problem: `<${inside}> can't hold <${name}>` };
    if (gradient) {
      const id = attributes.get("id");
      if (!id || !/^[\w-]{1,40}$/u.test(id)) return { problem: `a <${name}> needs a plain id` };
      if (defined.has(id)) return { problem: `two gradients are called ${id}` };
      if (defined.size >= APP_ICON_LIMITS.maxGradients) return { problem: `it has more than ${APP_ICON_LIMITS.maxGradients} gradients` };
      const read = written(name, attributes, gradient);
      if ("problem" in read) return read;
      defined.set(id, nameOf(id));
      gradients += `<${name} id="${nameOf(id)}"${read.text}>${selfClosing ? `</${name}>` : ""}`;
      if (!selfClosing) open.push(name);
      continue;
    }
    if (inside === "defs") return { problem: `<defs> holds only gradients, not <${name}>` };
    if (name === "defs") {
      if (!selfClosing) open.push(name);
      continue;
    }
    if (name === "g") {
      if (open.length > APP_ICON_LIMITS.maxDepth) return { problem: "its groups are nested too deep" };
      const read = written(name, attributes, PAINT);
      if ("problem" in read) return read;
      drawn += `<g${read.text}>${selfClosing ? "</g>" : ""}`;
      if (!selfClosing) open.push(name);
      continue;
    }
    const shape = own(SHAPES, name);
    if (!shape) return { problem: `<${name}> isn't allowed` };
    if (shapes === 0 && !fillsSquare(name, attributes)) return { problem: `its first shape is the background, <rect width="${APP_ICON_VIEW}" height="${APP_ICON_VIEW}" fill="…"/>` };
    if (++shapes > APP_ICON_LIMITS.maxShapes) return { problem: `it has more than ${APP_ICON_LIMITS.maxShapes} shapes` };
    for (const needed of shape.needs) if (!attributes.get(needed)) return { problem: `a <${name}> has no ${needed}` };
    const read = written(name, attributes, { ...shape.attributes, ...PAINT });
    if ("problem" in read) return read;
    drawn += `<${name}${read.text}/>`;
    if (!selfClosing) open.push(name);
  }
  if (!closed) return { problem: "it has no </svg>" };
  if (shapes < 2) return { problem: "it has a background and nothing on it" };
  for (const id of used.keys()) if (!defined.has(id)) return { problem: `it uses a gradient it doesn't have, #${id}` };
  return { svg: `<svg viewBox="0 0 ${APP_ICON_VIEW} ${APP_ICON_VIEW}">${gradients ? `<defs>${gradients}</defs>` : ""}${around ? `<g${around}>${drawn}</g>` : drawn}</svg>` };
}
