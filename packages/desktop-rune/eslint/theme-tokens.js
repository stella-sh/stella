// A local lint rule for ui/**: corner radii, text sizes and colours come from the theme
// (radius.*, fontSize.* / look(), t.c.* / fixed.* / brand.*), not literals. Hex strings count only
// where they are painted (colour props, colour-named keys and variables, colour helpers), not in logic. ui/theme, ui/kit,
// ui/looks and ui/gallery define those tokens and are left out in eslint.config.js.

const HEX = /^#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

/** Rune's text-drawing elements: their `size` is a text size. */
const TEXT_ELEMENTS = new Set(["text", "input"]);

const numberOf = (node) => {
  if (!node) return null;
  if (node.type === "Literal" && typeof node.value === "number") return node.value;
  if (node.type === "UnaryExpression" && node.operator === "-" && node.argument.type === "Literal" && typeof node.argument.value === "number") return -node.argument.value;
  return null;
};

/** Words in a name that make it a paint: a prop, key or variable whose words include one of these takes a colour. */
const PAINT_WORDS = new Set([
  "color", "colour", "colors", "colours", "fill", "fills", "stroke", "background", "backgrounds", "bg", "tint", "ink",
  "border", "borders", "ring", "shadow", "shadows", "glow", "hover", "accent", "scrim", "caret", "outline", "gradient",
  "stops", "palette", "swatch", "swatches", "paint", "highlight", "foreground", "fg",
]);

/** The theme's colour helpers (ui/theme/color.ts): every string they take is a colour. */
const COLOUR_HELPERS = new Set(["alpha", "mix", "mixOklch", "hex", "withAlpha", "mixSrgbCss", "mixOklchCss"]);

/** `borderTop`, `TINT_DARK`, `hover-color` → its lower-case words. */
const wordsOf = (name) => name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").split(/[^A-Za-z0-9]+/).filter(Boolean).map((w) => w.toLowerCase());
const isPaintName = (name) => typeof name === "string" && wordsOf(name).some((w) => PAINT_WORDS.has(w));

/** Nodes a value passes through unchanged on its way to where it is used (a choice, a list, a cast). */
const PASS_THROUGH = new Set(["ConditionalExpression", "LogicalExpression", "ArrayExpression", "ObjectExpression", "SpreadElement", "TSAsExpression", "TSSatisfiesExpression", "TSNonNullExpression", "JSXExpressionContainer", "ChainExpression"]);

const calleeName = (callee) => (callee.type === "Identifier" ? callee.name : callee.type === "MemberExpression" && callee.property.type === "Identifier" ? callee.property.name : null);

/**
 * Whether a string at `node` is painted: it reaches a colour prop (`fill`, `color`, `border*`,
 * `shadows`, …), a colour-named key or variable, or a colour helper (`alpha()`, `mix()`), through
 * nothing but choices, lists and objects. A string compared, keyed on or passed elsewhere is logic.
 */
function isPaintContext(node) {
  let child = node;
  for (let parent = node.parent; parent; child = parent, parent = parent.parent) {
    if (parent.type === "ConditionalExpression" && parent.test === child) return false;
    if (parent.type === "Property") return parent.value === child && !parent.computed && isPaintName(keyName(parent));
    if (parent.type === "JSXAttribute") return parent.name.type === "JSXIdentifier" && isPaintName(parent.name.name);
    if (parent.type === "VariableDeclarator") return parent.init === child && parent.id.type === "Identifier" && isPaintName(parent.id.name);
    if (parent.type === "AssignmentExpression") return parent.right === child && isPaintName(parent.left.type === "Identifier" ? parent.left.name : parent.left.type === "MemberExpression" && !parent.left.computed ? parent.left.property.name : null);
    if (parent.type === "CallExpression" || parent.type === "NewExpression") return parent.arguments.includes(child) && COLOUR_HELPERS.has(calleeName(parent.callee));
    if (!PASS_THROUGH.has(parent.type)) return false;
  }
  return false;
}

const keyName = (prop) => (prop.key && (prop.key.type === "Identifier" ? prop.key.name : prop.key.type === "Literal" ? String(prop.key.value) : null)) || null;

/** An object literal's own keys, to tell a text look (`size` beside `weight` / `lineHeight`) and a gradient (`stops`) from other objects. */
const siblingKeys = (objectNode) => new Set(objectNode.properties.filter((p) => p.type === "Property").map(keyName).filter(Boolean));

export default {
  rules: {
    "theme-tokens": {
      meta: {
        type: "problem",
        docs: { description: "Radii, text sizes and colours in ui/** come from theme tokens, not literals." },
        messages: {
          radius: "Use a radius token (radius.xs … radius.full) instead of {{value}}.",
          size: "Use a fontSize token (or look()) instead of the text size {{value}}.",
          hex: "Use a theme colour (t.c.*, fixed.*, brand.*) instead of {{value}}.",
        },
        schema: [],
      },
      create(context) {
        const checkHex = (node, value) => {
          if (typeof value === "string" && HEX.test(value) && isPaintContext(node)) context.report({ node, messageId: "hex", data: { value } });
        };
        return {
          Literal(node) {
            checkHex(node, node.value);
          },
          CallExpression(node) {
            // `look(size, weight, …)` (ui/theme/scale.ts): its first argument is a text size.
            if (node.callee.type !== "Identifier" || node.callee.name !== "look") return;
            const value = numberOf(node.arguments[0]);
            if (value === null) return;
            context.report({ node: node.arguments[0], messageId: "size", data: { value: String(value) } });
          },
          TemplateLiteral(node) {
            if (node.expressions.length === 0) checkHex(node, node.quasis[0]?.value.cooked);
          },
          JSXAttribute(node) {
            const name = node.name && node.name.type === "JSXIdentifier" ? node.name.name : null;
            if (name !== "radius" && name !== "size") return;
            const element = node.parent && node.parent.name && node.parent.name.type === "JSXIdentifier" ? node.parent.name.name : null;
            // Rune elements are lowercase; a component's `size` (an icon's, a button's) is its own prop.
            if (!element || element[0] !== element[0].toLowerCase()) return;
            if (name === "size" && !TEXT_ELEMENTS.has(element)) return;
            const expr = node.value && node.value.type === "JSXExpressionContainer" ? node.value.expression : node.value;
            const value = numberOf(expr);
            if (value === null || value === 0) return;
            context.report({ node, messageId: name, data: { value: String(value) } });
          },
          Property(node) {
            if (node.parent.type !== "ObjectExpression") return;
            const key = keyName(node);
            if (key !== "radius" && key !== "size") return;
            const value = numberOf(node.value);
            if (value === null || value === 0) return;
            const keys = siblingKeys(node.parent);
            if (key === "radius") {
              // A radial gradient's reach, not a corner.
              if (keys.has("stops") || keys.has("center")) return;
              context.report({ node, messageId: "radius", data: { value: String(value) } });
              return;
            }
            // `size` is a text size only in a text look (beside its weight or line height).
            if (keys.has("weight") || keys.has("lineHeight")) context.report({ node, messageId: "size", data: { value: String(value) } });
          },
        };
      },
    },
  },
};