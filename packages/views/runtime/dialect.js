  // ------------------------------------------------------------------ web dialect
  // Views are written with the kit's components, but models write the React of web pages from habit:
  // lowercase HTML elements, Tailwind `className`, inline `style`, `onClick`, DOM-shaped `onChange`
  // events, lucide-react icons, `fetch` and `localStorage`. This part of the runtime (inlined into
  // runtime.js by scripts/gen-runtime.ts) turns each of those into the kit's own elements and calls
  // as the view renders, so such a file draws natively instead of failing.

  const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

  // ---------------------------------------------------------------- values

  const CSS_NAMED = {
    white: "#ffffff", black: "#000000", red: "#ff0000", green: "#008000", blue: "#0000ff", yellow: "#ffff00",
    orange: "#ffa500", purple: "#800080", pink: "#ffc0cb", gray: "#808080", grey: "#808080", silver: "#c0c0c0",
    navy: "#000080", teal: "#008080", maroon: "#800000", olive: "#808000", lime: "#00ff00", aqua: "#00ffff",
    cyan: "#00ffff", fuchsia: "#ff00ff", magenta: "#ff00ff", brown: "#a52a2a", gold: "#ffd700", indigo: "#4b0082",
    violet: "#ee82ee", coral: "#ff7f50", salmon: "#fa8072", tomato: "#ff6347", crimson: "#dc143c", khaki: "#f0e68c",
    beige: "#f5f5dc", ivory: "#fffff0", lavender: "#e6e6fa", turquoise: "#40e0d0", tan: "#d2b48c", chocolate: "#d2691e",
    whitesmoke: "#f5f5f5", gainsboro: "#dcdcdc", lightgray: "#d3d3d3", lightgrey: "#d3d3d3", darkgray: "#a9a9a9",
    darkgrey: "#a9a9a9", dimgray: "#696969", slategray: "#708090", lightblue: "#add8e6", skyblue: "#87ceeb",
    steelblue: "#4682b4", royalblue: "#4169e1", dodgerblue: "#1e90ff", darkblue: "#00008b", lightgreen: "#90ee90",
    darkgreen: "#006400", seagreen: "#2e8b57", forestgreen: "#228b22", darkred: "#8b0000", orangered: "#ff4500",
    hotpink: "#ff69b4", plum: "#dda0dd", orchid: "#da70d6", transparent: "#00000000",
  };

  /** A CSS colour as the kit takes it: theme names and hex/rgb/hsl/oklch pass, named colours become hex, the rest is dropped. */
  function cssColor(value) {
    if (typeof value !== "string") return undefined;
    const v = value.trim();
    if (!v || v === "inherit" || v === "currentColor" || v === "currentcolor" || v === "initial" || v === "unset" || v.indexOf("var(") >= 0 || v.indexOf("gradient") >= 0) return undefined;
    const named = CSS_NAMED[v.toLowerCase()];
    if (named) return named;
    return v;
  }

  /** A CSS length in points: numbers and px as they are, rem 16, em 14; percentages kept; anything else dropped. */
  function cssLength(value, allowPercent) {
    if (typeof value === "number") return isFinite(value) ? value : undefined;
    if (typeof value !== "string") return undefined;
    const v = value.trim();
    if (v === "100%" && allowPercent) return "full";
    let m = /^(-?\d*\.?\d+)(px|rem|em|pt|%)?$/.exec(v);
    if (!m) {
      if (v === "fit-content" || v === "max-content" || v === "min-content") return allowPercent ? "fit" : undefined;
      return undefined;
    }
    const n = Number(m[1]);
    const unit = m[2] || "px";
    if (unit === "%") return allowPercent ? n + "%" : undefined;
    if (unit === "rem") return n * 16;
    if (unit === "em") return n * 14;
    return n;
  }

  function cssPadding(value) {
    if (typeof value === "number") return value;
    if (typeof value !== "string") return undefined;
    const parts = value.trim().split(/\s+/).map((p) => cssLength(p, false));
    if (parts.some((p) => p === undefined)) return undefined;
    if (parts.length === 1) return parts[0];
    if (parts.length === 2) return [parts[0], parts[1]];
    if (parts.length === 3) return [parts[0], parts[1], parts[2], parts[1]];
    return [parts[0], parts[1], parts[2], parts[3]];
  }

  const ALIGN = { "flex-start": "start", start: "start", "self-start": "start", left: "start", center: "center", "flex-end": "end", end: "end", right: "end", stretch: "stretch", baseline: "baseline", normal: undefined };
  const JUSTIFY = { "flex-start": "start", start: "start", left: "start", center: "center", "flex-end": "end", end: "end", right: "end", "space-between": "between", "space-around": "around", "space-evenly": "evenly", between: "between", around: "around", evenly: "evenly" };

  function fontWeight(value) {
    if (value === "bold" || value === "bolder") return 700;
    if (value === "normal" || value === "lighter") return 400;
    const n = Number(value);
    if (!isFinite(n)) return undefined;
    return n >= 700 ? 700 : n >= 600 ? 600 : n >= 500 ? 500 : 400;
  }

  // ---------------------------------------------------------------- Tailwind

  const PALETTE = {
    slate: "f8fafc f1f5f9 e2e8f0 cbd5e1 94a3b8 64748b 475569 334155 1e293b 0f172a 020617",
    gray: "f9fafb f3f4f6 e5e7eb d1d5db 9ca3af 6b7280 4b5563 374151 1f2937 111827 030712",
    zinc: "fafafa f4f4f5 e4e4e7 d4d4d8 a1a1aa 71717a 52525b 3f3f46 27272a 18181b 09090b",
    neutral: "fafafa f5f5f5 e5e5e5 d4d4d4 a3a3a3 737373 525252 404040 262626 171717 0a0a0a",
    stone: "fafaf9 f5f5f4 e7e5e4 d6d3d1 a8a29e 78716c 57534e 44403c 292524 1c1917 0c0a09",
    red: "fef2f2 fee2e2 fecaca fca5a5 f87171 ef4444 dc2626 b91c1c 991b1b 7f1d1d 450a0a",
    orange: "fff7ed ffedd5 fed7aa fdba74 fb923c f97316 ea580c c2410c 9a3412 7c2d12 431407",
    amber: "fffbeb fef3c7 fde68a fcd34d fbbf24 f59e0b d97706 b45309 92400e 78350f 451a03",
    yellow: "fefce8 fef9c3 fef08a fde047 facc15 eab308 ca8a04 a16207 854d0e 713f12 422006",
    lime: "f7fee7 ecfccb d9f99d bef264 a3e635 84cc16 65a30d 4d7c0f 3f6212 365314 1a2e05",
    green: "f0fdf4 dcfce7 bbf7d0 86efac 4ade80 22c55e 16a34a 15803d 166534 14532d 052e16",
    emerald: "ecfdf5 d1fae5 a7f3d0 6ee7b7 34d399 10b981 059669 047857 065f46 064e3b 022c22",
    teal: "f0fdfa ccfbf1 99f6e4 5eead4 2dd4bf 14b8a6 0d9488 0f766e 115e59 134e4a 042f2e",
    cyan: "ecfeff cffafe a5f3fc 67e8f9 22d3ee 06b6d4 0891b2 0e7490 155e75 164e63 083344",
    sky: "f0f9ff e0f2fe bae6fd 7dd3fc 38bdf8 0ea5e9 0284c7 0369a1 075985 0c4a6e 082f49",
    blue: "eff6ff dbeafe bfdbfe 93c5fd 60a5fa 3b82f6 2563eb 1d4ed8 1e40af 1e3a8a 172554",
    indigo: "eef2ff e0e7ff c7d2fe a5b4fc 818cf8 6366f1 4f46e5 4338ca 3730a3 312e81 1e1b4b",
    violet: "f5f3ff ede9fe ddd6fe c4b5fd a78bfa 8b5cf6 7c3aed 6d28d9 5b21b6 4c1d95 2e1065",
    purple: "faf5ff f3e8ff e9d5ff d8b4fe c084fc a855f7 9333ea 7e22ce 6b21a8 581c87 3b0764",
    fuchsia: "fdf4ff fae8ff f5d0fe f0abfc e879f9 d946ef c026d3 a21caf 86198f 701a75 4a044e",
    pink: "fdf2f8 fce7f3 fbcfe8 f9a8d4 f472b6 ec4899 db2777 be185d 9d174d 831843 500724",
    rose: "fff1f2 ffe4e6 fecdd3 fda4af fb7185 f43f5e e11d48 be123c 9f1239 881337 4c0519",
  };
  const SHADES = [50, 100, 200, 300, 400, 500, 600, 700, 800, 900, 950];
  const NEUTRALS = { slate: 1, gray: 1, zinc: 1, neutral: 1, stone: 1 };
  let paletteMap = null;
  function paletteHex(family, shade) {
    if (!paletteMap) {
      paletteMap = {};
      for (const name in PALETTE) paletteMap[name] = PALETTE[name].split(" ");
    }
    const row = paletteMap[family];
    const i = SHADES.indexOf(shade);
    return row && i >= 0 ? "#" + row[i] : undefined;
  }
  const alphaHex = (hex, alpha) => {
    if (typeof hex !== "string" || !/^#[0-9a-fA-F]{6}$/.test(hex)) return hex;
    const a = Math.max(0, Math.min(255, Math.round(alpha * 255)));
    return hex + (a < 16 ? "0" : "") + a.toString(16);
  };

  let neutralShades = null;
  /**
   * A grey written as a CSS colour (`style={{ border: "1px solid #e5e7eb" }}`), as the theme role a
   * Tailwind grey of that shade plays, so it follows light and dark mode as the classes do; any other
   * colour as it is.
   */
  // How many column tracks a grid-template-columns value has, counting
// `repeat(n, …)` as n times its tracks (auto-fill/auto-fit count once).
function gridTracks(value) {
  let count = 0, depth = 0, token = "";
  const flush = () => {
    const t = token.trim();
    token = "";
    if (!t) return;
    const rep = /^repeat\(\s*(\d+)\s*,(.*)\)$/.exec(t);
    count += rep ? Number(rep[1]) * Math.max(1, gridTracks(rep[2])) : 1;
  };
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (depth === 0 && /\s/.test(ch)) flush();
    else token += ch;
  }
  flush();
  return count;
}

function themeColor(kind, color) {
    if (typeof color !== "string") return color;
    let hex = color.toLowerCase();
    if (/^#[0-9a-f]{3}$/.test(hex)) hex = "#" + hex[1] + hex[1] + hex[2] + hex[2] + hex[3] + hex[3];
    if (!/^#[0-9a-f]{6}$/.test(hex)) return color;
    if (!neutralShades) {
      neutralShades = {};
      for (const family in NEUTRALS) {
        const row = PALETTE[family].split(" ");
        for (let i = 0; i < row.length; i++) neutralShades["#" + row[i]] = SHADES[i];
      }
    }
    let shade = neutralShades[hex];
    if (shade === undefined) {
      const r = parseInt(hex.slice(1, 3), 16), g = parseInt(hex.slice(3, 5), 16), b = parseInt(hex.slice(5, 7), 16);
      if (Math.max(r, g, b) - Math.min(r, g, b) > 12) return color;
      const l = (r + g + b) / 765;
      if (l > 0.99) return kind === "bg" ? "surface" : kind === "border" ? "border" : color;
      shade = l > 0.95 ? 50 : l > 0.9 ? 100 : l > 0.83 ? 200 : l > 0.7 ? 300 : l > 0.55 ? 400 : l > 0.4 ? 500 : l > 0.3 ? 600 : l > 0.2 ? 700 : l > 0.12 ? 800 : 900;
    }
    if (kind === "border") return shade <= 400 ? "border" : color;
    if (kind === "bg") return shade <= 200 ? "subtle" : color;
    return shade >= 700 ? "text" : shade >= 400 ? "muted" : color;
  }

  /** shadcn/ui's theme tokens, as the kit's theme colours. */
  const TOKENS = {
    bg: { background: "background", foreground: "text", card: "surface", popover: "surface", primary: "accent", secondary: "subtle", muted: "subtle", accent: "subtle", destructive: "danger", border: "border", input: "border", ring: "accent", white: "surface", black: "text", transparent: "#00000000" },
    text: { foreground: "text", "card-foreground": "text", "popover-foreground": "text", primary: "accent", "primary-foreground": "#ffffff", "secondary-foreground": "text", muted: "muted", "muted-foreground": "muted", "accent-foreground": "text", destructive: "danger", "destructive-foreground": "#ffffff", white: "#ffffff", black: "text", background: "surface" },
    border: { border: "border", input: "border", primary: "accent", destructive: "danger", ring: "accent", white: "border", black: "text", transparent: "#00000000" },
  };

  /** A Tailwind colour for a `bg`, `text` or `border` utility, following light and dark mode where it can. */
  function twColor(kind, value) {
    let alpha = 1;
    const slash = value.lastIndexOf("/");
    if (slash > 0) {
      const a = Number(value.slice(slash + 1));
      if (isFinite(a)) alpha = a > 1 ? a / 100 : a;
      value = value.slice(0, slash);
    }
    if (value[0] === "[") return cssColor(value.slice(1, -1).replace(/_/g, " "));
    const token = TOKENS[kind][value];
    if (token) return alpha < 1 && token[0] === "#" ? alphaHex(token, alpha) : token;
    const dash = value.lastIndexOf("-");
    if (dash < 0) return undefined;
    const family = value.slice(0, dash);
    const shade = Number(value.slice(dash + 1));
    const hex = paletteHex(family, shade);
    if (!hex) return undefined;
    if (NEUTRALS[family] === 1) {
      // Greys follow the theme: the light-mode role each shade plays, in the user's own colours.
      if (kind === "border") return "border";
      if (kind === "bg") return shade <= 300 ? "subtle" : shade <= 600 ? "muted" : "text";
      return shade <= 300 ? hex : shade <= 600 ? "muted" : "text";
    }
    if (kind === "bg" && shade <= 200 && alpha === 1) return alphaHex(paletteHex(family, 500), shade === 50 ? 0.08 : shade === 100 ? 0.14 : 0.22);
    if (kind !== "bg" && theme.dark && shade >= 600) return paletteHex(family, Math.max(300, 1000 - shade)) || hex;
    return alpha < 1 ? alphaHex(hex, alpha) : hex;
  }

  /** A Tailwind spacing step in points (`4` is 16), `px` 1, or an arbitrary `[12px]`. */
  function twSpace(value) {
    if (value === "px") return 1;
    if (value === "0") return 0;
    if (value[0] === "[") {
      const v = cssLength(value.slice(1, -1), false);
      return typeof v === "number" ? v : undefined;
    }
    const n = Number(value);
    return isFinite(n) ? n * 4 : undefined;
  }

  const MAX_W = { xs: 320, sm: 384, md: 448, lg: 512, xl: 576, "2xl": 672, "3xl": 768, "4xl": 896, "5xl": 1024, "6xl": 1152, "7xl": 1280, prose: 640, full: "full" };
  function twSize(value, max) {
    if (value === "full" || value === "screen" || value === "dvh" || value === "svh" || value === "lvh" || value === "dvw") return "full";
    if (value === "fit" || value === "max" || value === "min") return "fit";
    if (value === "auto") return undefined;
    if (max && hasOwn(MAX_W, value)) return MAX_W[value];
    if (value[0] === "[") return cssLength(value.slice(1, -1), true);
    const frac = /^(\d+)\/(\d+)$/.exec(value);
    if (frac) return Math.round((Number(frac[1]) / Number(frac[2])) * 1000) / 10 + "%";
    return twSpace(value);
  }

  const TEXT_SIZE = { xs: 12, sm: 13, base: 14, lg: 16, xl: 18, "2xl": 21, "3xl": 26, "4xl": 32, "5xl": 40, "6xl": 48, "7xl": 56, "8xl": 64, "9xl": 72 };
  const RADIUS = { none: 0, sm: 2, "": 4, md: 6, lg: 8, xl: 12, "2xl": 16, "3xl": 24, full: "full" };
  const WEIGHT = { thin: 400, extralight: 400, light: 400, normal: 400, medium: 500, semibold: 600, bold: 700, extrabold: 700, black: 700 };

  /** What one element's classes and inline style ask for: box props, text props, and its layout. */
  function emptyLook() {
    return { box: {}, text: {}, layout: null, columns: 0, margin: null, scroll: null, hover: undefined, press: undefined, cursor: undefined, transform: undefined, fit: undefined, sides: null, position: null, inset: null, list: null, divide: false, page: false };
  }

  const lookCache = new Map();

  /** Reads a Tailwind class list (responsive, dark and state variants other than hover/active are left out: views are narrow-first and follow the theme). */
  function classLook(className) {
    const key = (theme.dark ? "d" : "l") + className;
    const hit = lookCache.get(key);
    if (hit) return hit;
    const look = emptyLook();
    const list = className.split(/\s+/);
    for (let i = 0; i < list.length; i++) {
      let cls = list[i];
      if (!cls) continue;
      if (cls[0] === "!") cls = cls.slice(1);
      const colon = cls.lastIndexOf(":");
      let state = "";
      if (colon >= 0) {
        state = cls.slice(0, colon);
        cls = cls.slice(colon + 1);
        if (state !== "hover" && state !== "active") continue;
      }
      twClass(look, cls, state);
    }
    // A page's own neutral fill (`min-h-screen bg-gray-50`): the view sits on Stella's surface instead.
    if (look.page && (look.box.background === "subtle" || look.box.background === "surface" || look.box.background === "background")) delete look.box.background;
    // White text on a near-black fill: the fill follows the theme, so the text follows it too.
    if (look.box.background === "text" && look.text.color === "#ffffff") look.text.color = "surface";
    if (lookCache.size > 1024) lookCache.clear();
    lookCache.set(key, look);
    return look;
  }

  function side(look, which, value) {
    const s = look.sides || (look.sides = [undefined, undefined, undefined, undefined]);
    for (let i = 0; i < which.length; i++) s[which[i]] = value;
  }
  function marginSide(look, which, value) {
    const s = look.margin || (look.margin = [0, 0, 0, 0]);
    for (let i = 0; i < which.length; i++) s[which[i]] = value;
  }
  const SIDES = { "": [0, 1, 2, 3], x: [1, 3], y: [0, 2], t: [0], r: [1], b: [2], l: [3], s: [3], e: [1] };
  const INSET_SIDES = { inset: [0, 1, 2, 3], "inset-x": [1, 3], "inset-y": [0, 2], top: [0], right: [1], bottom: [2], left: [3], start: [3], end: [1] };
  /** Where an absolutely placed element sits in its parent: [top, right, bottom, left], undefined where unset. */
  function inset(look, which, value) {
    const s = look.inset || (look.inset = [undefined, undefined, undefined, undefined]);
    for (let i = 0; i < which.length; i++) s[which[i]] = value;
  }

  function twClass(look, cls, state) {
    const box = look.box;
    const text = look.text;
    let m;
    if (state) {
      if ((m = /^bg-(.+)$/.exec(cls))) {
        const c = twColor("bg", m[1]);
        if (c) {
          if (state === "hover") look.hover = c;
          else look.press = c;
        }
      }
      return;
    }
    switch (cls) {
      case "flex": case "inline-flex": if (look.layout !== "Column") look.layout = "Row"; return;
      case "flex-row": case "flex-row-reverse": look.layout = "Row"; return;
      case "flex-col": case "flex-col-reverse": look.layout = "Column"; return;
      case "grid": case "inline-grid": if (!look.layout) look.layout = "Grid"; return;
      case "hidden": box.hidden = true; return;
      case "flex-wrap": box.wrap = true; return;
      case "flex-1": case "flex-auto": case "grow": case "flex-grow": box.grow = 1; return;
      case "grow-0": case "flex-none": box.grow = 0; return;
      case "shrink-0": case "flex-shrink-0": box.shrink = 0; return;
      case "shrink": box.shrink = 1; return;
      case "border": case "border-2": case "border-4": case "border-8": if (box.border === undefined) box.border = true; return;
      case "border-0": case "border-none": box.border = false; return;
      case "shadow": case "shadow-sm": case "shadow-xs": box.shadow = "sm"; return;
      case "shadow-md": box.shadow = "md"; return;
      case "shadow-lg": case "shadow-xl": case "shadow-2xl": box.shadow = "lg"; return;
      case "shadow-none": box.shadow = undefined; return;
      case "italic": text.italic = true; return;
      case "not-italic": text.italic = false; return;
      case "underline": text.underline = true; return;
      case "line-through": text.strike = true; return;
      case "no-underline": text.underline = false; return;
      case "font-mono": text.mono = true; return;
      case "truncate": text.lines = 1; return;
      case "text-left": case "text-start": text.align = "start"; return;
      case "text-center": text.align = "center"; return;
      case "text-right": case "text-end": text.align = "end"; return;
      case "uppercase": case "lowercase": case "capitalize": look.transform = cls; return;
      case "cursor-pointer": look.cursor = "pointer"; return;
      case "overflow-auto": case "overflow-y-auto": case "overflow-scroll": case "overflow-y-scroll": look.scroll = "y"; return;
      case "overflow-x-auto": case "overflow-x-scroll": look.scroll = look.scroll || "x"; return;
      case "aspect-square": box.aspect = 1; return;
      case "aspect-video": box.aspect = 16 / 9; return;
      case "object-cover": look.fit = "cover"; return;
      case "object-contain": look.fit = "contain"; return;
      case "mx-auto": case "m-auto": return;
      case "absolute": case "fixed": look.position = "absolute"; return;
      case "relative": case "static": case "sticky": look.position = null; return;
      case "list-disc": case "list-square": look.list = "disc"; return;
      case "list-decimal": look.list = "decimal"; return;
      case "list-none": look.list = "none"; return;
      case "divide-y": case "divide-x": look.divide = true; return;
      default: break;
    }
    if ((m = /^(-?)(inset|inset-x|inset-y|top|right|bottom|left|start|end)-(.+)$/.exec(cls))) {
      const v = m[1] ? 0 : m[3] === "0" ? 0 : twSpace(m[3]);
      if (typeof v === "number") inset(look, INSET_SIDES[m[2]], v);
      return;
    }
    if ((m = /^gap-(x-|y-)?(.+)$/.exec(cls))) {
      const v = twSpace(m[2]);
      if (v !== undefined && (m[1] === undefined || box.gap === undefined)) box.gap = v;
      return;
    }
    if ((m = /^space-(x|y)-(.+)$/.exec(cls))) {
      const v = twSpace(m[2]);
      if (v !== undefined) box.gap = v;
      if (!look.layout) look.layout = m[1] === "x" ? "Row" : "Column";
      return;
    }
    if ((m = /^p([xytrblse]?)-(.+)$/.exec(cls))) {
      const v = twSpace(m[2]);
      if (v !== undefined) side(look, SIDES[m[1]], v);
      return;
    }
    if ((m = /^m([xytrblse]?)-(.+)$/.exec(cls))) {
      const v = twSpace(m[2]);
      if (typeof v === "number" && v > 0) marginSide(look, SIDES[m[1]], v);
      return;
    }
    if ((m = /^-?m[xytrblse]?-/.exec(cls))) return;
    if ((m = /^grid-cols-(\d+)$/.exec(cls))) {
      look.columns = Number(m[1]);
      if (!look.layout || look.layout === "Column") look.layout = "Grid";
      return;
    }
    if ((m = /^items-(.+)$/.exec(cls))) {
      const v = { start: "start", end: "end", center: "center", stretch: "stretch", baseline: "baseline" }[m[1]];
      if (v) box.align = v;
      return;
    }
    if ((m = /^justify-(.+)$/.exec(cls))) {
      const v = JUSTIFY[m[1]];
      if (v) box.justify = v;
      return;
    }
    if ((m = /^(w|h|min-w|min-h|max-w|max-h|size)-(.+)$/.exec(cls))) {
      const max = m[1] === "max-w";
      if ((m[1] === "min-h" || m[1] === "h") && (m[2] === "screen" || m[2] === "dvh" || m[2] === "svh")) {
        look.page = true;
        return;
      }
      const v = twSize(m[2], max);
      if (v === undefined) return;
      if (m[1] === "w") box.width = v;
      else if (m[1] === "h") box.height = v;
      else if (m[1] === "min-w") { if (v !== 0) box.minWidth = v; }
      else if (m[1] === "min-h") { if (v !== 0) box.minHeight = v; }
      else if (m[1] === "max-w") box.maxWidth = v;
      else if (m[1] === "max-h") box.maxHeight = v;
      else { box.width = v; box.height = v; }
      return;
    }
    if ((m = /^rounded(?:-(?:t|b|l|r|s|e|tl|tr|bl|br|ss|se|es|ee))?(?:-(.+))?$/.exec(cls))) {
      const k = m[1] === undefined ? "" : m[1];
      if (hasOwn(RADIUS, k)) box.radius = RADIUS[k];
      else if (k[0] === "[") box.radius = cssLength(k.slice(1, -1), false);
      return;
    }
    if ((m = /^border-(t|b|l|r|x|y|s|e)(?:-|$)/.exec(cls))) return;
    if ((m = /^border-(.+)$/.exec(cls))) {
      if (/^(solid|dashed|dotted|double)$/.test(m[1])) return;
      const c = twColor("border", m[1]);
      if (c) box.border = c;
      return;
    }
    if ((m = /^bg-(.+)$/.exec(cls))) {
      const c = twColor("bg", m[1]);
      if (c) box.background = c;
      return;
    }
    if ((m = /^text-(.+)$/.exec(cls))) {
      const v = m[1];
      if (hasOwn(TEXT_SIZE, v)) text.size = TEXT_SIZE[v];
      else if (v[0] === "[" && /\d/.test(v[1])) {
        const n = cssLength(v.slice(1, -1), false);
        if (typeof n === "number") text.size = n;
      } else {
        const c = twColor("text", v);
        if (c) text.color = c;
      }
      return;
    }
    if ((m = /^font-(.+)$/.exec(cls))) {
      if (hasOwn(WEIGHT, m[1])) text.weight = WEIGHT[m[1]];
      return;
    }
    if ((m = /^line-clamp-(\d+)$/.exec(cls))) {
      text.lines = Number(m[1]);
      return;
    }
    if ((m = /^opacity-(\d+)$/.exec(cls))) {
      box.opacity = Number(m[1]) / 100;
      return;
    }
    if ((m = /^aspect-\[(\d+)\/(\d+)\]$/.exec(cls))) box.aspect = Number(m[1]) / Number(m[2]);
  }

  /** What an inline `style={{…}}` asks for, on top of `look`. */
  function styleLook(style, look) {
    const box = look.box;
    const text = look.text;
    for (const raw in style) {
      const value = style[raw];
      if (value === undefined || value === null || value === "") continue;
      const k = raw.indexOf("-") >= 0 ? raw.replace(/-([a-z])/g, (_, c) => c.toUpperCase()) : raw;
      switch (k) {
        case "display":
          if (value === "flex" || value === "inline-flex") { if (look.layout !== "Column") look.layout = "Row"; }
          else if (value === "grid" || value === "inline-grid") { if (!look.layout) look.layout = "Grid"; }
          else if (value === "none") box.hidden = true;
          break;
        case "position": look.position = value === "absolute" || value === "fixed" ? "absolute" : null; break;
        case "top": case "right": case "bottom": case "left": case "inset": {
          const v = cssLength(value, false);
          if (typeof v === "number") inset(look, k === "inset" ? [0, 1, 2, 3] : [{ top: 0, right: 1, bottom: 2, left: 3 }[k]], Math.max(0, v));
          break;
        }
        case "listStyle": case "listStyleType": look.list = /none/.test(String(value)) ? "none" : /decimal/.test(String(value)) ? "decimal" : "disc"; break;
        case "flexDirection": look.layout = String(value).indexOf("column") === 0 ? "Column" : "Row"; break;
        case "flexWrap": if (value === "wrap") box.wrap = true; break;
        case "gap": case "rowGap": case "columnGap": { const v = cssLength(typeof value === "string" ? value.split(/\s+/)[0] : value, false); if (typeof v === "number" && (k === "gap" || box.gap === undefined)) box.gap = v; break; }
        case "padding": { const v = cssPadding(value); if (v !== undefined) { const p = Array.isArray(v) ? (v.length === 2 ? [v[0], v[1], v[0], v[1]] : v) : [v, v, v, v]; side(look, [0, 1, 2, 3], undefined); look.sides = p.slice(); } break; }
        case "paddingTop": case "paddingRight": case "paddingBottom": case "paddingLeft": {
          const v = cssLength(value, false);
          if (typeof v === "number") side(look, [{ paddingTop: 0, paddingRight: 1, paddingBottom: 2, paddingLeft: 3 }[k]], v);
          break;
        }
        case "paddingInline": case "paddingHorizontal": { const v = cssLength(value, false); if (typeof v === "number") side(look, [1, 3], v); break; }
        case "paddingBlock": case "paddingVertical": { const v = cssLength(value, false); if (typeof v === "number") side(look, [0, 2], v); break; }
        case "margin": { const v = cssPadding(value); if (v !== undefined) { const p = Array.isArray(v) ? (v.length === 2 ? [v[0], v[1], v[0], v[1]] : v) : [v, v, v, v]; look.margin = p.map((n) => (typeof n === "number" && n > 0 ? n : 0)); } break; }
        case "marginTop": case "marginRight": case "marginBottom": case "marginLeft": {
          const v = cssLength(value, false);
          if (typeof v === "number" && v > 0) marginSide(look, [{ marginTop: 0, marginRight: 1, marginBottom: 2, marginLeft: 3 }[k]], v);
          break;
        }
        case "alignItems": { const v = ALIGN[value]; if (v) box.align = v; break; }
        case "justifyContent": { const v = JUSTIFY[value]; if (v) box.justify = v; break; }
        case "flex": { const n = typeof value === "number" ? value : parseFloat(String(value)); if (isFinite(n) && n > 0) box.grow = n; else if (value === "none") box.grow = 0; break; }
        case "flexGrow": { const n = Number(value); if (isFinite(n)) box.grow = n; break; }
        case "flexShrink": { const n = Number(value); if (isFinite(n)) box.shrink = n; break; }
        case "width": case "height": case "minWidth": case "maxWidth": case "minHeight": case "maxHeight": {
          const v = cssLength(value, true);
          if (v !== undefined) box[k] = v;
          break;
        }
        case "aspectRatio": { const parts = String(value).split("/"); const n = parts.length === 2 ? Number(parts[0]) / Number(parts[1]) : Number(value); if (isFinite(n) && n > 0) box.aspect = n; break; }
        case "background": case "backgroundColor": { const c = themeColor("bg", cssColor(value)); if (c) box.background = c; break; }
        case "borderRadius": { const v = cssLength(value, false); if (typeof v === "number") box.radius = v >= 999 ? "full" : v; else if (value === "50%") box.radius = "full"; break; }
        case "border": {
          if (value === "none" || value === 0 || value === "0") { box.border = false; break; }
          const parts = String(value).split(/\s+/);
          let color;
          for (let i = 0; i < parts.length; i++) if (!/^\d|^(solid|dashed|dotted|double|thin|medium|thick)$/.test(parts[i])) color = cssColor(parts[i]);
          box.border = themeColor("border", color) || true;
          break;
        }
        case "borderColor": { const c = themeColor("border", cssColor(value)); if (c) box.border = c; break; }
        case "borderWidth": if (box.border === undefined && Number(parseFloat(String(value))) > 0) box.border = true; break;
        case "boxShadow": if (value !== "none") box.shadow = "sm"; break;
        case "opacity": { const n = Number(value); if (isFinite(n)) box.opacity = n; break; }
        case "overflow": case "overflowY": if (value === "auto" || value === "scroll") look.scroll = "y"; break;
        case "overflowX": if (value === "auto" || value === "scroll") look.scroll = look.scroll || "x"; break;
        case "gridTemplateColumns": {
          const n = typeof value === "number" ? value : gridTracks(String(value));
          if (n > 0) { look.columns = n; look.layout = "Grid"; }
          break;
        }
        case "color": { const c = themeColor("text", cssColor(value)); if (c) text.color = c; break; }
        case "fontSize": { const v = cssLength(value, false); if (typeof v === "number") text.size = v; break; }
        case "fontWeight": { const w = fontWeight(value); if (w) text.weight = w; break; }
        case "fontStyle": if (value === "italic") text.italic = true; break;
        case "fontFamily": if (/mono|courier|consolas|menlo/i.test(String(value))) text.mono = true; break;
        case "textAlign": { const v = ALIGN[value]; if (v === "start" || v === "center" || v === "end") text.align = v; break; }
        case "textDecoration": case "textDecorationLine": if (String(value).indexOf("underline") >= 0) text.underline = true; if (String(value).indexOf("line-through") >= 0) text.strike = true; break;
        case "textTransform": if (value === "uppercase" || value === "lowercase" || value === "capitalize") look.transform = value; break;
        case "cursor": look.cursor = String(value); break;
        case "objectFit": if (value === "cover" || value === "contain") look.fit = value; break;
        default: break;
      }
    }
    return look;
  }

  /** The look of an element's `className` and `style`, or null when it has neither. */
  function lookOf(props) {
    const cls = typeof props.className === "string" ? props.className.trim() : typeof props.class === "string" ? props.class.trim() : "";
    const style = props.style && typeof props.style === "object" && !Array.isArray(props.style) ? props.style : null;
    if (!cls && !style) return null;
    const base = cls ? classLook(cls) : null;
    if (!style) return base;
    const look = emptyLook();
    if (base) {
      for (const k in base.box) look.box[k] = base.box[k];
      for (const k in base.text) look.text[k] = base.text[k];
      look.layout = base.layout; look.columns = base.columns; look.scroll = base.scroll; look.hover = base.hover; look.press = base.press;
      look.cursor = base.cursor; look.transform = base.transform; look.fit = base.fit;
      look.margin = base.margin ? base.margin.slice() : null;
      look.sides = base.sides ? base.sides.slice() : null;
      look.position = base.position; look.inset = base.inset ? base.inset.slice() : null; look.list = base.list; look.divide = base.divide;
    }
    return styleLook(style, look);
  }

  /** The padding a look's sides make, in the kit's shape. */
  function paddingOf(look) {
    const s = look.sides;
    if (!s) return undefined;
    const t = s[0] || 0, r = s[1] || 0, b = s[2] || 0, l = s[3] || 0;
    if (t === r && r === b && b === l) return t;
    if (t === b && r === l) return [t, r];
    return [t, r, b, l];
  }

  const BOX_KEYS = ["gap", "align", "justify", "wrap", "grow", "shrink", "width", "height", "minWidth", "maxWidth", "minHeight", "maxHeight", "aspect", "background", "radius", "border", "shadow", "opacity", "hidden"];
  const TEXT_KEYS = ["size", "weight", "color", "align", "italic", "underline", "strike", "lines", "mono"];
  /** Whether a look draws a box of its own (a fill, an outline, padding or a size), not just text. */
  const drawsBox = (look) => !!look && (look.sides !== null || look.box.background !== undefined || (look.box.border !== undefined && look.box.border !== false) || look.box.radius !== undefined || look.box.shadow !== undefined || look.box.width !== undefined || look.box.height !== undefined || look.box.maxWidth !== undefined || look.box.minWidth !== undefined || look.box.minHeight !== undefined || look.box.maxHeight !== undefined || look.hover !== undefined);
  const hasText = (look) => {
    if (!look) return false;
    for (const k in look.text) return true;
    return look.transform !== undefined;
  };

  /** Props for a kit box from a look, under the element's own explicit props. */
  function boxFrom(look, into) {
    if (!look) return into;
    for (let i = 0; i < BOX_KEYS.length; i++) {
      const k = BOX_KEYS[i];
      if (look.box[k] !== undefined && into[k] === undefined) into[k] = look.box[k];
    }
    const pad = paddingOf(look);
    if (pad !== undefined && into.padding === undefined) into.padding = pad;
    return into;
  }
  function textFrom(look, into) {
    if (!look) return into;
    for (let i = 0; i < TEXT_KEYS.length; i++) {
      const k = TEXT_KEYS[i];
      if (look.text[k] !== undefined && into[k] === undefined) into[k] = look.text[k];
    }
    return into;
  }

  // ---------------------------------------------------------------- inherited text

  /** What CSS lets text inherit (colour, size, weight, style, family, alignment, case) from the elements around the one rendering. */
  const textStack = [];
  const NO_TEXT = {};
  const INHERITED = ["color", "size", "weight", "italic", "mono", "align"];
  const inheritedText = () => (textStack.length ? textStack[textStack.length - 1] : NO_TEXT);
  /** The inherited text after an element with `look`, or null when it adds nothing. */
  function inheritFrom(look) {
    if (!look) return null;
    let merged = null;
    for (let i = 0; i < INHERITED.length; i++) {
      const k = INHERITED[i];
      if (look.text[k] === undefined) continue;
      if (!merged) merged = { ...inheritedText() };
      merged[k] = look.text[k];
    }
    if (look.transform) {
      if (!merged) merged = { ...inheritedText() };
      merged.transform = look.transform;
    }
    return merged;
  }
  /** Text props for a text element: what it inherits, then its tag's own (`base`), then its look. */
  function textProps(look, base) {
    const inh = inheritedText();
    const out = {};
    for (const k in inh) if (k !== "transform") out[k] = inh[k];
    for (const k in base) out[k] = base[k];
    if (look) for (const k in look.text) out[k] = look.text[k];
    return out;
  }
  const transformOf = (look) => (look && look.transform) || inheritedText().transform;

  // ---------------------------------------------------------------- events

  /** A React DOM event stand-in, for handlers written as `(e) => …`. */
  function domEvent(type, target) {
    const t = target || {};
    return {
      type,
      target: t,
      currentTarget: t,
      nativeEvent: {},
      key: t.key,
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() {},
      persist() {},
    };
  }
  const clickOf = (fn) => (value) => fn(domEvent("click", { value }));

  // ---------------------------------------------------------------- children

  const flatChildren = (children, out) => {
    if (children === null || children === undefined || children === false || children === true) return out;
    if (Array.isArray(children)) {
      for (let i = 0; i < children.length; i++) flatChildren(children[i], out);
      return out;
    }
    out.push(children);
    return out;
  };

  const INLINE_TAGS = { span: 1, strong: 1, b: 1, em: 1, i: 1, u: 1, s: 1, del: 1, ins: 1, small: 1, code: 1, kbd: 1, samp: 1, mark: 1, sub: 1, sup: 1, abbr: 1, cite: 1, q: 1, time: 1, a: 1, br: 1, var: 1, bdi: 1, data: 1 };
  /** Whether children can all sit in one run of text (strings and plain inline elements). */
  function inlineOnly(children) {
    for (let i = 0; i < children.length; i++) {
      const c = children[i];
      if (typeof c === "string" || typeof c === "number") continue;
      if (!isElement(c)) return false;
      if (typeof c.type === "string") {
        if (INLINE_TAGS[c.type] !== 1) return false;
        if (c.type === "a" && typeof c.props.onClick === "function" && !c.props.href) return false;
        if (drawsBox(lookOf(c.props))) return false;
        if (!inlineOnly(flatChildren(c.props.children, []))) return false;
        continue;
      }
      if (c.type === api.Text) continue;
      return false;
    }
    return true;
  }

  function transformText(children, how) {
    if (!how) return children;
    return children.map((c) => {
      if (typeof c !== "string") return c;
      if (how === "uppercase") return c.toUpperCase();
      if (how === "lowercase") return c.toLowerCase();
      return c.replace(/\b([a-z])/g, (x) => x.toUpperCase());
    });
  }

  /** Plain text of children, for a `<button>` label, an `<option>` or a `<summary>`. */
  function textOf(children) {
    let s = "";
    const list = flatChildren(children, []);
    for (let i = 0; i < list.length; i++) {
      const c = list[i];
      if (typeof c === "string" || typeof c === "number") s += c;
      else if (isElement(c) && c.props) s += textOf(c.props.children);
    }
    return s;
  }

  // ---------------------------------------------------------------- lucide-react

  const lucideComponents = new Map();
  /** A lucide-react icon component (`Trash2`), drawn by the kit's Icon from the same catalog. */
  function lucideIcon(name, key) {
    let fn = lucideComponents.get(name);
    if (fn) return fn;
    const icon = key || String(name).replace(/^Lucide(?=[A-Z])/, "").replace(/([a-z0-9])Icon$/, "$1");
    fn = function LucideIcon(props) {
      const p = props || {};
      const look = lookOf(p);
      const out = { name: icon };
      const size = typeof p.size === "number" ? p.size : typeof p.size === "string" ? Number(p.size) : look && typeof look.box.width === "number" ? look.box.width : look && typeof look.box.height === "number" ? look.box.height : undefined;
      if (size && isFinite(size)) out.size = size;
      const color = themeColor("text", cssColor(p.color)) || (look ? look.text.color : undefined) || inheritedText().color;
      if (color) out.color = color;
      const el = h(api.Icon, out);
      return typeof p.onClick === "function" ? h(api.Pressable, { onPress: clickOf(p.onClick) }, el) : el;
    };
    fn.$$lucide = icon;
    lucideComponents.set(name, fn);
    return fn;
  }

  /** `import { Plus, Search } from "lucide-react"`: the names the compiler saw imported, with their catalog names (a VM without Proxy can't take any name). */
  function lucideModule(names) {
    const mod = { __esModule: true };
    const map = names && typeof names === "object" ? names : {};
    for (const name in map) mod[name] = lucideIcon(name, map[name]);
    mod.createLucideIcon = (name) => lucideIcon(name);
    Object.defineProperty(mod, "icons", { get: () => mod });
    return mod;
  }

  // ---------------------------------------------------------------- class names

  function cn() {
    const out = [];
    const add = (v) => {
      if (!v) return;
      if (typeof v === "string" || typeof v === "number") out.push(String(v));
      else if (Array.isArray(v)) for (let i = 0; i < v.length; i++) add(v[i]);
      else if (typeof v === "object") for (const k in v) if (v[k]) out.push(k);
    };
    for (let i = 0; i < arguments.length; i++) add(arguments[i]);
    return out.join(" ");
  }
  const classNamesModule = { __esModule: true, default: cn, cn, clsx: cn, classNames: cn, twMerge: cn, twJoin: cn };

  // ---------------------------------------------------------------- uncontrolled inputs

  /** An `<input>` with no `value`: it keeps what the user types, as the browser does. */
  function UncontrolledField(props) {
    const [value, setValue] = useState(props.defaultValue === undefined || props.defaultValue === null ? "" : String(props.defaultValue));
    const change = props.onChange;
    return h(api.TextField, { ...props.field, value, onChange: (v) => { setValue(v); if (change) change(v); } });
  }
  function UncontrolledDate(props) {
    const [value, setValue] = useState(props.defaultValue === undefined || props.defaultValue === "" ? null : props.defaultValue);
    const change = props.onChange;
    return h(api.DatePicker, { ...props.field, value, onChange: (v) => { setValue(v); if (change) change(v); } });
  }
  function UncontrolledCheck(props) {
    const [checked, setChecked] = useState(!!props.defaultChecked);
    const change = props.onChange;
    return h(api.Checkbox, { ...props.field, checked, onChange: (v) => { setChecked(v); if (change) change(v); } });
  }

  // ---------------------------------------------------------------- elements

  /** The innermost `<form onSubmit>` being rendered, which its submit buttons and Enter in its fields call. */
  const formStack = [];
  const formSubmit = () => {
    const fn = formStack.length ? formStack[formStack.length - 1] : null;
    return fn ? () => fn(domEvent("submit", {})) : null;
  };

  const HEADINGS = { h1: { size: 26, weight: 700 }, h2: { size: 21, weight: 700 }, h3: { size: 18, weight: 600 }, h4: { size: 16, weight: 600 }, h5: { size: 14, weight: 600 }, h6: { size: 13, weight: 600 } };
  const TEXT_TAGS = {
    p: {}, span: {}, label: {}, strong: { weight: 700 }, b: { weight: 700 }, em: { italic: true }, i: { italic: true }, u: { underline: true },
    ins: { underline: true }, s: { strike: true }, del: { strike: true }, small: { variant: "caption" }, code: { mono: true }, kbd: { mono: true },
    samp: { mono: true }, mark: {}, sub: { size: 11 }, sup: { size: 11 }, abbr: {}, cite: { italic: true }, q: {}, time: {}, var: { italic: true },
    figcaption: { variant: "caption" }, caption: { variant: "caption" }, legend: { weight: 600 }, dt: { weight: 600 }, dd: {}, blockquote: { italic: true, color: "muted" },
    bdi: {}, data: {}, summary: { weight: 600 },
  };
  const SILENT = { svg: 1, canvas: 1, iframe: 1, script: 1, style: 1, link: 1, meta: 1, head: 1, title: 1, noscript: 1, template: 1, object: 1, embed: 1, path: 1, circle: 1, rect: 1, line: 1, polyline: 1, polygon: 1, g: 1, defs: 1 };

  const FIELD_TAGS = { input: 1, textarea: 1, select: 1 };
  const placed = (c) => {
    if (!isElement(c) || !c.props) return null;
    if (typeof c.type !== "string" && !(typeof c.type === "function" && c.type.$$lucide)) return null;
    const look = lookOf(c.props);
    return look && look.position === "absolute" ? look : null;
  };

  /**
   * Children placed with `absolute`: an icon inside a search field sits beside the field in a row, as
   * the kit's fields take no padding to make room; anything else (a badge on a card, an overlay) is a
   * layer over the box at its edges.
   */
  function placeAbsolute(tag, props, look, children, key) {
    const flow = [];
    const layers = [];
    for (let i = 0; i < children.length; i++) {
      const at = placed(children[i]);
      if (at) layers.push([children[i], at]);
      else flow.push(children[i]);
    }
    if (!layers.length) return null;
    // "placed": its absolute children are placed, so the boxes made here don't place them again.
    const rest = { ...look, position: "placed", box: { ...look.box } };
    if (!flow.length) return boxElement(tag, props, rest, layers.map((l) => l[0]), key);
    if (flow.some((c) => isElement(c) && FIELD_TAGS[c.type] === 1)) {
      const before = [];
      const after = [];
      for (let i = 0; i < layers.length; i++) {
        const s = layers[i][1].inset || [];
        (s[1] !== undefined && s[3] === undefined ? after : before).push(layers[i][0]);
      }
      const row = { ...rest, layout: "Row", box: { gap: 8, ...rest.box, align: "center" } };
      return boxElement(tag, props, row, [...before, h(api.Column, { grow: 1 }, flow), ...after], key);
    }
    const base = boxElement(tag, props, rest, flow, null);
    const stack = {};
    for (const k of ["width", "height", "grow", "maxWidth", "minWidth", "hidden"]) if (rest.box[k] !== undefined) stack[k] = rest.box[k];
    const out = [base];
    for (let i = 0; i < layers.length; i++) {
      const s = layers[i][1].inset || [];
      const fill = s[0] !== undefined && s[2] !== undefined && s[1] !== undefined && s[3] !== undefined;
      out.push(
        h(api.Column, {
          width: "full",
          height: "full",
          align: fill ? "stretch" : s[1] !== undefined && s[3] === undefined ? "end" : s[3] !== undefined && s[1] === undefined ? "start" : "center",
          justify: fill ? "start" : s[2] !== undefined && s[0] === undefined ? "end" : s[0] !== undefined ? "start" : "center",
          padding: [s[0] || 0, s[1] || 0, s[2] || 0, s[3] || 0],
        }, layers[i][0]),
      );
    }
    return h(api.Stack, withKey(stack, key), out);
  }

  /** `divide-y`: a hairline between each child. */
  function divided(children) {
    const out = [];
    for (let i = 0; i < children.length; i++) {
      const c = children[i];
      if (c === null || c === undefined || c === false || c === true || c === "") continue;
      if (out.length) out.push(h(api.Divider, {}));
      out.push(c);
    }
    return out;
  }

  /** A layout box for a block element (div, section, ul…): Row, Column, Grid or Scroll by its look. */
  function boxElement(tag, props, look, children, key) {
    if (look && look.position !== "absolute" && look.position !== "placed") {
      const made = placeAbsolute(tag, props, look, children, key);
      if (made) return made;
    }
    if (look && look.divide) children = divided(children);
    const box = boxFrom(look, {});
    if (props.hidden === true) box.hidden = true;
    let type = api.Column;
    if (look && look.layout === "Row") {
      type = api.Row;
      if (box.align === undefined) box.align = "stretch";
    } else if (look && look.layout === "Grid" && look.columns > 1) {
      type = api.Grid;
      box.columns = look.columns;
    }
    if (look && look.scroll) {
      const inner = { ...box };
      const scrollProps = { horizontal: look.scroll === "x" };
      for (const k of ["width", "height", "maxHeight", "maxWidth", "minHeight", "grow", "background", "radius", "border"]) {
        if (inner[k] !== undefined) {
          scrollProps[k] = inner[k];
          delete inner[k];
        }
      }
      return h(api.Scroll, withKey(scrollProps, key), h(type, inner, children));
    }
    const press = pressHandlers(props);
    if (press) {
      const pressable = { ...box, ...press };
      if (look && look.hover) pressable.hoverBackground = look.hover;
      if (look && look.press) pressable.pressBackground = look.press;
      if (look && look.cursor) pressable.cursor = look.cursor;
      if (type === api.Column) return h(api.Pressable, withKey(pressable, key), children);
      const inner = {};
      for (const k of ["gap", "align", "justify", "wrap", "columns"]) {
        if (pressable[k] !== undefined) {
          inner[k] = pressable[k];
          delete pressable[k];
        }
      }
      return h(api.Pressable, withKey(pressable, key), h(type, inner, children));
    }
    return h(type, withKey(box, key), children);
  }

  const withKey = (props, key) => {
    if (key !== null && key !== undefined) props.key = key;
    return props;
  };

  /** The press, double press and hover handlers React DOM names, as the kit's. */
  function pressHandlers(props) {
    let out = null;
    if (typeof props.onClick === "function") (out || (out = {})).onPress = clickOf(props.onClick);
    if (typeof props.onDoubleClick === "function") (out || (out = {})).onDoublePress = clickOf(props.onDoubleClick);
    if (typeof props.onContextMenu === "function") (out || (out = {})).onLongPress = clickOf(props.onContextMenu);
    const enter = props.onMouseEnter || props.onPointerEnter;
    const leave = props.onMouseLeave || props.onPointerLeave;
    if (typeof enter === "function" || typeof leave === "function") {
      (out || (out = {})).onHover = (inside) => {
        const fn = inside ? enter : leave;
        if (typeof fn === "function") fn(domEvent(inside ? "mouseenter" : "mouseleave", {}));
      };
    }
    if (props.disabled && out) out.disabled = true;
    return out;
  }

  /** Text for a text element (p, span, h1…), or a box around it when its look draws one. */
  function textElement(tag, props, look, children, key) {
    const base = HEADINGS[tag] || TEXT_TAGS[tag] || {};
    const textProps_ = textProps(look, base);
    if (tag === "a" && typeof props.href === "string" && props.href) textProps_.href = props.href;
    if (tag === "a" && (look === null || look.text.color === undefined)) textProps_.color = "accent";
    const kids = transformText(children, transformOf(look));
    const press = pressHandlers(props);
    const boxed = drawsBox(look) || press;
    if (!boxed) {
      // Text takes the share of a row its classes give it (`flex-1`, `w-full`).
      if (look) for (const k of ["grow", "width", "maxWidth", "hidden"]) if (look.box[k] !== undefined && textProps_[k] === undefined) textProps_[k] = look.box[k];
      return h(api.Text, withKey(textProps_, key), kids);
    }
    const box = boxFrom(look, {});
    if (press) {
      Object.assign(box, press);
      if (look && look.hover) box.hoverBackground = look.hover;
      if (look && look.cursor) box.cursor = look.cursor;
      return h(api.Pressable, withKey(box, key), h(api.Text, textProps_, kids));
    }
    if (box.align === undefined) box.align = "start";
    return h(api.Column, withKey(box, key), h(api.Text, textProps_, kids));
  }

  /** A run of children where text and blocks mix: strings become Text with the parent's text look. */
  function wrapLooseText(children, look) {
    const t = textProps(look, {});
    let any = false;
    for (const k in t) any = true;
    const how = transformOf(look);
    if (!any && !how) return children;
    return children.map((c) => (typeof c === "string" || typeof c === "number" ? h(api.Text, t, transformText([String(c)], how)) : c));
  }

  /** The `<li>`s of a list, each with its marker. */
  function listItems(children, ordered) {
    let n = 0;
    return children.map((c) => {
      if (!isElement(c) || c.type !== "li") return c;
      n += 1;
      const look = lookOf(c.props);
      const inner = flatChildren(c.props.children, []);
      const body = inlineOnly(inner) ? h(api.Text, textProps(look, {}), transformText(inner, transformOf(look))) : h(api.Column, { gap: 4, grow: 1 }, wrapLooseText(inner, look));
      return h(api.Row, withKey({ gap: 8, align: "start" }, c.key), h(api.Text, { color: "muted" }, ordered ? n + "." : "•"), body);
    });
  }

  const inputTarget = (props, value, checked) => ({
    value: value === undefined ? "" : String(value),
    valueAsNumber: Number(value),
    checked: !!checked,
    name: props.name,
    id: props.id,
    type: props.type || "text",
  });

  function inputElement(tag, props, look, key) {
    const type = tag === "textarea" ? "textarea" : String(props.type || "text").toLowerCase();
    const change = typeof props.onChange === "function" ? props.onChange : typeof props.onInput === "function" ? props.onInput : null;
    const disabled = !!props.disabled;
    if (type === "checkbox" || type === "radio") {
      const field = { disabled, ...(typeof props["aria-label"] === "string" ? { label: props["aria-label"] } : {}) };
      const onChange = change ? (checked) => change(domEvent("change", inputTarget(props, props.value === undefined ? "on" : props.value, checked))) : undefined;
      if (props.checked === undefined) return h(UncontrolledCheck, withKey({ field, defaultChecked: props.defaultChecked, onChange }, key));
      return h(api.Checkbox, withKey({ ...field, checked: !!props.checked, ...(onChange ? { onChange } : {}) }, key));
    }
    if (type === "range") {
      const value = Number(props.value === undefined ? props.defaultValue : props.value);
      const out = { value: isFinite(value) ? value : 0, disabled };
      for (const k of ["min", "max", "step"]) if (props[k] !== undefined && isFinite(Number(props[k]))) out[k] = Number(props[k]);
      if (change) out.onChange = (v) => change(domEvent("change", inputTarget(props, v, false)));
      if (look && look.box.width !== undefined) out.width = look.box.width;
      return h(api.Slider, withKey(out, key));
    }
    if (type === "date" || type === "datetime-local") {
      const field = { disabled };
      if (type === "datetime-local") field.time = true;
      if (typeof props.min === "string" && props.min) field.min = props.min;
      if (typeof props.max === "string" && props.max) field.max = props.max;
      if (typeof props.placeholder === "string") field.placeholder = props.placeholder;
      if (typeof props["aria-label"] === "string") field.label = props["aria-label"];
      if (look && look.box.width !== undefined) field.width = look.box.width;
      const onChange = change ? (v) => change(domEvent("change", inputTarget(props, v, false))) : undefined;
      if (props.value === undefined) return h(UncontrolledDate, withKey({ field, defaultValue: props.defaultValue, onChange }, key));
      return h(api.DatePicker, withKey({ ...field, value: props.value === "" ? null : props.value, ...(onChange ? { onChange } : {}) }, key));
    }
    if (type === "submit" || type === "button" || type === "reset") {
      const label = props.value !== undefined ? String(props.value) : type === "submit" ? "Submit" : "";
      const press = typeof props.onClick === "function" ? clickOf(props.onClick) : type === "submit" ? formSubmit() : null;
      return h(api.Button, withKey({ disabled, ...(press ? { onPress: press } : {}) }, key), label);
    }
    if (type === "hidden") return null;
    if (type === "file") return fileInput(props, look, key, disabled);
    const field = { disabled };
    if (typeof props.placeholder === "string") field.placeholder = props.placeholder;
    if (type === "password") field.secure = true;
    if (type === "textarea") field.multiline = true;
    if (props.autoFocus) field.autoFocus = true;
    if (look) {
      if (look.box.width !== undefined) field.width = look.box.width;
      if (look.box.grow !== undefined) field.grow = look.box.grow;
    }
    const keyDown = typeof props.onKeyDown === "function" ? props.onKeyDown : typeof props.onKeyPress === "function" ? props.onKeyPress : typeof props.onKeyUp === "function" ? props.onKeyUp : null;
    const submitForm = formSubmit();
    if (keyDown || submitForm) {
      field.onSubmit = (v) => {
        if (keyDown) keyDown(domEvent("keydown", { ...inputTarget(props, v, false), key: "Enter" }));
        else if (submitForm) submitForm();
      };
    }
    const onChange = change ? (v) => change(domEvent("change", inputTarget(props, v, false))) : undefined;
    const given = props.value !== undefined ? props.value : tag === "textarea" && props.children !== undefined ? textOf(props.children) : undefined;
    if (given === undefined || given === null) return h(UncontrolledField, withKey({ field, defaultValue: props.defaultValue, onChange }, key));
    return h(api.TextField, withKey({ ...field, value: String(given), ...(onChange ? { onChange } : {}) }, key));
  }

  // ---------------------------------------------------------------- files

  /** A picked file as the browser's `File`: `text()`, `arrayBuffer()` and the facts, plus the picked file's `dataUrl`. */
  function webFile(picked) {
    const file = {};
    for (const k in picked) if (k !== "text") file[k] = picked[k];
    if (file.lastModified === undefined) file.lastModified = Date.now();
    file.webkitRelativePath = "";
    if (picked.$file !== undefined) hidden(file, "$file", picked.$file);
    if (typeof picked.text === "string") hidden(file, "$text", picked.text);
    hidden(file, "text", () => (typeof picked.text === "string" ? Promise.resolve(picked.text) : picked.bytes().then((b) => new TextDecoder().decode(b))));
    hidden(file, "arrayBuffer", () => picked.bytes());
    hidden(file, "bytes", () => picked.bytes());
    hidden(file, "base64", () => picked.base64());
    return file;
  }

  function fileList(files) {
    const list = files.map(webFile);
    hidden(list, "item", (i) => list[i] || null);
    return list;
  }

  /** `<input type="file">`: a button that opens the device's picker (the photo library for images on phones). */
  function fileInput(props, look, key, disabled) {
    const change = typeof props.onChange === "function" ? props.onChange : typeof props.onInput === "function" ? props.onInput : null;
    const multiple = !!props.multiple;
    const accept = typeof props.accept === "string" ? props.accept : undefined;
    const open = () => {
      const options = accept ? { accept } : {};
      const picking = multiple ? stella.pickFiles(options) : stella.pickFile(options).then((f) => (f ? [f] : []));
      return picking.then((files) => {
        if (!files.length || !change) return;
        const list = fileList(files);
        change(domEvent("change", { files: list, value: "C:\\fakepath\\" + list[0].name, name: props.name, id: props.id, type: "file" }));
      });
    };
    const target = { click: () => { open().catch((e) => consoleShim.warn(String(e && e.message ? e.message : e))); }, value: "", files: [], focus: noop, blur: noop };
    if (props.ref && typeof props.ref === "object") props.ref.current = target;
    else if (typeof props.ref === "function") props.ref(target);
    if (props.hidden === true || (look && look.box.hidden)) return null;
    const images = !!accept && /image/.test(accept);
    const label = typeof props["aria-label"] === "string" ? props["aria-label"] : typeof props.title === "string" ? props.title : images ? (multiple ? "Choose photos" : "Choose a photo") : multiple ? "Choose files" : "Choose a file";
    return h(api.Button, withKey({ variant: "secondary", icon: images ? "image-plus" : "upload", disabled, onPress: target.click }, key), label);
  }

  /** The browser's FileReader over picked files; `readAsDataURL` of an image gives its preview (`dataUrl`). */
  class FileReaderShim {
    constructor() {
      this.result = null;
      this.error = null;
      this.readyState = 0;
      this.onload = null;
      this.onloadend = null;
      this.onerror = null;
      this.onloadstart = null;
      this.$listeners = [];
    }
    addEventListener(type, fn) { this.$listeners.push([type, fn]); }
    removeEventListener(type, fn) { this.$listeners = this.$listeners.filter((l) => l[0] !== type || l[1] !== fn); }
    abort() {}
    $fire(type) {
      const event = { type, target: this, currentTarget: this };
      const own = this["on" + type];
      if (typeof own === "function") own.call(this, event);
      for (const l of this.$listeners) if (l[0] === type) l[1].call(this, event);
    }
    $read(file, how) {
      this.readyState = 1;
      const done = (value) => { this.result = value; this.readyState = 2; this.$fire("load"); this.$fire("loadend"); };
      const failed = (e) => { this.error = e; this.readyState = 2; this.$fire("error"); this.$fire("loadend"); };
      const f = file || {};
      const typeOf = () => (typeof f.type === "string" && f.type ? f.type : "application/octet-stream");
      let p;
      if (how === "dataUrl") p = typeof f.dataUrl === "string" ? Promise.resolve(f.dataUrl) : f.base64().then((b) => "data:" + typeOf() + ";base64," + b);
      else if (how === "text") p = typeof f.$text === "string" ? Promise.resolve(f.$text) : typeof f.text === "string" ? Promise.resolve(f.text) : typeof f.text === "function" ? f.text() : f.bytes().then((b) => new TextDecoder().decode(b));
      else if (how === "binary") p = f.base64().then((b) => atob(b));
      else p = f.bytes();
      Promise.resolve(p).then(done, failed);
    }
    readAsDataURL(file) { this.$read(file, "dataUrl"); }
    readAsText(file) { this.$read(file, "text"); }
    readAsArrayBuffer(file) { this.$read(file, "bytes"); }
    readAsBinaryString(file) { this.$read(file, "binary"); }
  }

  // `URL.createObjectURL(file)` for `<img src>`: a picked image's preview.
  try {
    if (typeof URL === "function" && typeof URL.createObjectURL !== "function") {
      URL.createObjectURL = (file) => (file && typeof file.dataUrl === "string" ? file.dataUrl : file && typeof file.src === "string" ? file.src : "");
      URL.revokeObjectURL = () => {};
    }
  } catch (e) {
    // A VM whose URL can't take new members: views use file.dataUrl instead.
  }

  function selectElement(props, look, children, key) {
    const options = [];
    const visit = (list) => {
      for (let i = 0; i < list.length; i++) {
        const c = list[i];
        if (!isElement(c)) continue;
        if (c.type === "option") {
          const label = textOf(c.props.children);
          options.push({ value: c.props.value === undefined ? label : String(c.props.value), label: label || String(c.props.value || "") });
        } else if (c.type === "optgroup") visit(flatChildren(c.props.children, []));
      }
    };
    visit(children);
    const change = typeof props.onChange === "function" ? props.onChange : null;
    const value = props.value !== undefined ? String(props.value) : props.defaultValue !== undefined ? String(props.defaultValue) : options.length ? options[0].value : "";
    const out = { value, options, disabled: !!props.disabled };
    if (change) out.onChange = (v) => change(domEvent("change", inputTarget(props, v, false)));
    if (look && look.box.width !== undefined) out.width = look.box.width;
    return h(api.Select, withKey(out, key));
  }

  function buttonElement(props, look, children, key) {
    const press = typeof props.onClick === "function" ? clickOf(props.onClick) : props.type !== "button" ? formSubmit() : null;
    const disabled = !!props.disabled;
    // A button the page styles itself (its own fill, outline or text colour) keeps that look.
    if (look && (look.box.background !== undefined || look.box.border !== undefined || look.text.color !== undefined || look.sides !== null)) {
      const box = boxFrom(look, {});
      if (press) box.onPress = press;
      if (disabled) box.disabled = true;
      if (look.hover) box.hoverBackground = look.hover;
      if (look.press) box.pressBackground = look.press;
      if (box.align === undefined) box.align = "center";
      const row = { gap: look.box.gap !== undefined ? look.box.gap : 6, align: "center", justify: look.box.justify || "center" };
      const t = textProps(look, {});
      if (t.weight === undefined) t.weight = 500;
      const kids = children.map((c) => (typeof c === "string" || typeof c === "number" ? h(api.Text, t, transformText([String(c)], transformOf(look))) : c));
      delete box.gap;
      delete box.justify;
      return ownWidth(h(api.Pressable, box, h(api.Row, row, kids)), look, key);
    }
    const out = { disabled };
    if (press) out.onPress = press;
    if (typeof props.title === "string") out.tooltip = props.title;
    const icons = [];
    const rest = [];
    for (let i = 0; i < children.length; i++) {
      const c = children[i];
      if (isElement(c) && typeof c.type === "function" && c.type.$$lucide) icons.push(c.type.$$lucide);
      else if (isElement(c) && c.type === api.Icon && c.props && typeof c.props.name === "string") icons.push(c.props.name);
      else rest.push(c);
    }
    if (icons.length) out.icon = icons[0];
    if (rest.length === 0 && icons.length) out.variant = "ghost";
    if (look && look.box.width === "full") out.fullWidth = true;
    if (inlineOnly(rest)) return ownWidth(h(api.Button, out, rest.length ? textOf(rest) : undefined), look, key);
    const box = { onPress: out.onPress, disabled };
    return ownWidth(h(api.Pressable, box, h(api.Row, { gap: 6, align: "center" }, children)), look, key);
  }

  /** A button is as wide as its label, as on the web, unless its classes stretch it: a column would stretch it to the full width. */
  function ownWidth(el, look, key) {
    if (look && (look.box.width !== undefined || look.box.grow)) {
      if (key !== null && key !== undefined) el.key = key;
      return el;
    }
    return h(api.Row, withKey({}, key), el);
  }

  /** The kit's element for a lowercase HTML element, or null to draw nothing. */
  function fromDom(node) {
    const tag = node.type.toLowerCase();
    const props = node.props || {};
    const key = node.key;
    if (SILENT[tag] === 1) return null;
    const look = lookOf(props);
    let children = flatChildren(props.children, []);
    if (props.dangerouslySetInnerHTML && typeof props.dangerouslySetInnerHTML.__html === "string") {
      children = [props.dangerouslySetInnerHTML.__html.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")];
    }
    let el;
    switch (tag) {
      case "br": return "\n";
      case "hr": return h(api.Divider, withKey({}, key));
      case "img": {
        const out = { src: String(props.src || "") };
        if (typeof props.alt === "string") out.alt = props.alt;
        for (const k of ["width", "height"]) {
          const v = cssLength(props[k], true);
          if (v !== undefined) out[k] = v;
        }
        if (look) {
          for (const k of ["width", "height", "maxWidth", "maxHeight", "aspect", "radius", "border"]) if (look.box[k] !== undefined && out[k] === undefined) out[k] = look.box[k];
          if (look.fit) out.fit = look.fit;
        }
        el = h(api.Image, withKey(out, key));
        break;
      }
      case "input": case "textarea": el = inputElement(tag, props, look, key); break;
      case "select": el = selectElement(props, look, children, key); break;
      case "option": case "optgroup": return null;
      case "button": el = buttonElement(props, look, children, key); break;
      case "progress": case "meter": {
        const max = Number(props.max === undefined ? 1 : props.max) || 1;
        const value = props.value === undefined ? undefined : Number(props.value) / max;
        el = h(api.Progress, withKey(value === undefined || !isFinite(value) ? {} : { value }, key));
        break;
      }
      case "video": case "audio": {
        let src = props.src;
        if (!src) for (const c of children) if (isElement(c) && c.type === "source" && c.props.src) { src = c.props.src; break; }
        const out = { src: String(src || "") };
        for (const k of ["autoplay", "autoPlay", "loop", "muted"]) if (props[k]) out[k === "autoPlay" ? "autoplay" : k] = true;
        // Players have controls by default; only an explicit `controls={false}` takes them away.
        if (props.controls === false) out.controls = false;
        if (tag === "audio" && typeof props.title === "string") out.title = props.title;
        el = h(tag === "video" ? api.Video : api.Audio, withKey(out, key));
        break;
      }
      case "details": {
        let title = "";
        const rest = [];
        for (const c of children) {
          if (isElement(c) && c.type === "summary") title = textOf(c.props.children);
          else rest.push(c);
        }
        const out = { title: title || "Details" };
        if (props.open !== undefined) out.defaultOpen = !!props.open;
        el = h(api.Disclosure, withKey(out, key), wrapLooseText(rest, look));
        break;
      }
      case "ul": case "ol": case "menu": {
        // Tailwind's base styles take list markers away; a list styled with classes shows them only when it asks.
        const marked = look === null ? tag !== "menu" : look.list === "disc" || look.list === "decimal";
        if (!marked) {
          el = boxElement(tag, props, look, children, key);
          break;
        }
        const box = { gap: 4, ...boxFrom(look, {}) };
        const items = listItems(children, look && look.list ? look.list === "decimal" : tag === "ol");
        el = h(api.Column, withKey(box, key), look && look.divide ? divided(items) : items);
        break;
      }
      case "table": case "thead": case "tbody": case "tfoot": {
        el = h(api.Column, withKey(boxFrom(look, {}), key), children);
        break;
      }
      case "tr": {
        el = h(api.Row, withKey(boxFrom(look, { gap: 12, align: "start" }), key), children);
        break;
      }
      case "td": case "th": {
        const body = inlineOnly(children) ? [h(api.Text, textProps(look, tag === "th" ? { weight: 600 } : {}), transformText(children, transformOf(look)))] : wrapLooseText(children, look);
        el = h(api.Column, withKey(boxFrom(look, { grow: 1 }), key), body);
        break;
      }
      case "form": {
        const submit = typeof props.onSubmit === "function" ? props.onSubmit : null;
        el = boxElement(tag, props, look, wrapLooseText(children, look), key);
        return { $$form: submit, el: marginAround(el, look, key) };
      }
      default: {
        if (hasOwn(TEXT_TAGS, tag) || hasOwn(HEADINGS, tag) || tag === "a") {
          if (inlineOnly(children)) {
            el = textElement(tag, props, look, children, key);
            if (tag === "a" && !props.href && typeof props.onClick !== "function") break;
            if (tag === "a" && props.href && drawsBox(look)) {
              el = h(api.Pressable, withKey({ ...boxFrom(look, {}), onPress: () => stella.openUrl(String(props.href)) }, key), h(api.Text, textProps(look, { href: String(props.href) }), children));
            }
            break;
          }
          // Text elements holding blocks (a label around an input, a link around a card) lay them out in a row or column.
          const rowish = tag === "label" || tag === "span" || tag === "a";
          const lk = look || emptyLook();
          const layoutLook = lk.layout ? lk : { ...lk, layout: rowish ? "Row" : "Column", box: rowish ? { gap: 8, align: "center", ...lk.box } : lk.box };
          const href = tag === "a" && typeof props.href === "string" && props.href ? String(props.href) : null;
          const ps = href && typeof props.onClick !== "function" ? { ...props, onClick: () => stella.openUrl(href) } : props;
          el = boxElement(tag, ps, layoutLook, wrapLooseText(children, layoutLook), key);
          break;
        }
        // A block (div, section, header, li…): one run of text when that's all it holds, else a box.
        if (children.length > 0 && inlineOnly(children) && !(look && (look.layout === "Row" || look.layout === "Grid" || look.scroll))) {
          const t = textProps(look, {});
          const kids = transformText(children, transformOf(look));
          const press = pressHandlers(props);
          if (!drawsBox(look) && !press) {
            if (props.hidden === true || (look && look.box.hidden)) t.hidden = true;
            el = h(api.Text, withKey(t, key), kids);
            break;
          }
          el = boxElement(tag, props, look, [h(api.Text, t, kids)], key);
          break;
        }
        el = boxElement(tag, props, look, wrapLooseText(children, look), key);
      }
    }
    return marginAround(el, look, key);
  }

  /** CSS margins, as a padded wrapper (the kit has no margins); it takes over the element's share of a row. */
  function marginAround(el, look, key) {
    if (!el || !look || !look.margin || !isElement(el)) return el;
    const m = look.margin;
    if (!(m[0] || m[1] || m[2] || m[3])) return el;
    const wrap = { padding: [m[0], m[1], m[2], m[3]] };
    if (look.box.grow !== undefined) wrap.grow = look.box.grow;
    if (look.box.width === "full") wrap.width = "full";
    return h(api.Column, withKey(wrap, key), el);
  }

  /** React habits on the kit's own elements: `className`, `style`, `onClick`, hover handlers. */
  const HOST_PRESSES = { Pressable: 1, Button: 1 };
  function adaptHost(node) {
    const props = node.props;
    if (!props) return node;
    const hasLook = props.className !== undefined || props.style !== undefined || props.class !== undefined;
    const hasHabit = props.onClick !== undefined || props.onMouseEnter !== undefined || props.onMouseLeave !== undefined || props.onDoubleClick !== undefined;
    if (!hasLook && !hasHabit) return node;
    const name = node.type.$$host;
    const look = hasLook ? lookOf(props) : null;
    const out = {};
    for (const k in props) {
      if (k === "className" || k === "class" || k === "style" || k === "onClick" || k === "onMouseEnter" || k === "onMouseLeave" || k === "onDoubleClick" || k === "onPointerEnter" || k === "onPointerLeave" || k === "ref") continue;
      out[k] = props[k];
    }
    if (look) {
      if (name === "Text") textFrom(look, out);
      else if (name === "Icon") {
        if (out.size === undefined && typeof look.box.width === "number") out.size = look.box.width;
        if (out.color === undefined && look.text.color) out.color = look.text.color;
      } else {
        boxFrom(look, out);
        if (name === "Pressable") {
          if (look.hover && out.hoverBackground === undefined) out.hoverBackground = look.hover;
          if (look.press && out.pressBackground === undefined) out.pressBackground = look.press;
        }
      }
    }
    const press = hasHabit ? pressHandlers(props) : null;
    if (press && HOST_PRESSES[name] === 1) {
      if (out.onPress === undefined && press.onPress) out.onPress = press.onPress;
      if (name === "Pressable") {
        if (out.onDoublePress === undefined && press.onDoublePress) out.onDoublePress = press.onDoublePress;
        if (out.onHover === undefined && press.onHover) out.onHover = press.onHover;
      }
      return { $$v: 1, type: node.type, props: out, key: node.key };
    }
    const el = { $$v: 1, type: node.type, props: out, key: press ? null : node.key };
    if (!press) return marginAround(el, look, node.key);
    return h(api.Pressable, withKey(press, node.key), el);
  }

  // ---------------------------------------------------------------- the kit's web spellings

  // What the kit's own props take besides their kit values, as view.d.ts declares: the t-shirt
  // scale for spacing, radius and text and icon sizes, named weights, left/right, and the web's
  // name for a prop that means exactly one kit prop. Mapped here, so every device draws them alike.
  const SPACE = { xs: 4, sm: 8, md: 12, lg: 16, xl: 24, "2xl": 32 };
  const ICON_SIZE = { xs: 12, sm: 14, md: 16, lg: 20, xl: 24, "2xl": 32 };
  const TEXT_VARIANT = { xs: "caption", sm: "caption", md: "body", lg: "subheading", xl: "heading", "2xl": "title" };
  const RADIUS_STEP = { none: 0, xs: "sm", "2xl": "xl" };
  const WEIGHT_NAME = { normal: 400, medium: 500, semibold: 600, bold: 700 };
  const SIDE = { left: "start", right: "end" };
  // [from, to] pairs, in the order they apply.
  const RENAMED = { Text: [["tone", "color"]], Disclosure: [["label", "title"]], Tabs: [["items", "tabs"]], Chart: [["xKey", "x"], ["yKey", "y"], ["series", "y"]] };

  const spaceOf = (v) => (typeof v === "string" && hasOwn(SPACE, v) ? SPACE[v] : v);
  const sideColumns = (columns) => (columns.some((c) => c && hasOwn(SIDE, c.align)) ? columns.map((c) => (c && hasOwn(SIDE, c.align) ? Object.assign({}, c, { align: SIDE[c.align] }) : c)) : columns);

  const hasString = (values) => {
    for (let i = 0; i < values.length; i++) if (typeof values[i] === "string") return true;
    return false;
  };

  /**
   * Whether `kitSpellings` could change anything in these props: most elements have no web spellings, and this
   * says so without copying or calling anything. It may say yes when nothing changes, never no when something does.
   */
  function mayRespell(name, props) {
    if (typeof props.gap === "string" || typeof props.radius === "string") return true;
    const pad = props.padding;
    if (typeof pad === "string" || (Array.isArray(pad) && hasString(pad))) return true;
    switch (name) {
      case "Text": {
        const align = props.align;
        return props.tone !== undefined || typeof props.size === "string" || typeof props.weight === "string" || (align !== undefined && (typeof align !== "string" || align === "left" || align === "right"));
      }
      case "Icon":
      case "Spacer":
        return typeof props.size === "string";
      case "Button":
        return props.label !== undefined;
      case "Table":
        return Array.isArray(props.columns);
      case "Disclosure":
        return props.label !== undefined;
      case "Tabs":
        return props.items !== undefined;
      case "Chart":
        return props.xKey !== undefined || props.yKey !== undefined || props.series !== undefined;
    }
    return false;
  }

  /** A kit element's props with the web's spellings as the kit's own, or the same props when it has none. */
  function kitSpellings(name, props) {
    let out = null;
    const set = (k, v) => {
      if (!out) out = Object.assign({}, props);
      out[k] = v;
    };
    if (typeof props.gap === "string" && hasOwn(SPACE, props.gap)) set("gap", SPACE[props.gap]);
    const pad = props.padding;
    if (typeof pad === "string" && hasOwn(SPACE, pad)) set("padding", SPACE[pad]);
    else if (Array.isArray(pad) && hasString(pad)) set("padding", pad.map(spaceOf));
    if (typeof props.radius === "string" && hasOwn(RADIUS_STEP, props.radius)) set("radius", RADIUS_STEP[props.radius]);
    const renamed = RENAMED[name];
    if (renamed) {
      for (let i = 0; i < renamed.length; i++) {
        const from = renamed[i][0];
        if (props[from] === undefined) continue;
        const to = renamed[i][1];
        if (props[to] === undefined) set(to, props[from]);
        if (out) delete out[from];
      }
    }
    if (name === "Text") {
      if (typeof props.size === "string" && hasOwn(TEXT_VARIANT, props.size)) {
        set("variant", props.variant === undefined ? TEXT_VARIANT[props.size] : props.variant);
        delete out.size;
      }
      if (typeof props.weight === "string" && hasOwn(WEIGHT_NAME, props.weight)) set("weight", WEIGHT_NAME[props.weight]);
      if (hasOwn(SIDE, props.align)) set("align", SIDE[props.align]);
    } else if (name === "Icon") {
      if (typeof props.size === "string" && hasOwn(ICON_SIZE, props.size)) set("size", ICON_SIZE[props.size]);
    } else if (name === "Spacer") {
      if (typeof props.size === "string" && hasOwn(SPACE, props.size)) set("size", SPACE[props.size]);
    } else if (name === "Button") {
      if (props.label !== undefined) {
        set("children", props.children === undefined ? props.label : props.children);
        delete out.label;
      }
    } else if (name === "Table" && Array.isArray(props.columns)) {
      const columns = sideColumns(props.columns);
      if (columns !== props.columns) set("columns", columns);
    }
    return out || props;
  }

  /**
   * Remembers `made` on the element `node` itself, as a hidden property. The VM traces a WeakMap like a Map, so a
   * WeakMap keyed by elements kept every element ever rendered until the view ran out of memory; on the element,
   * the cache goes when the element does.
   */
  function remember(node, name, made) {
    if (Object.isExtensible(node)) Object.defineProperty(node, name, { value: made, writable: true, configurable: true });
    return made;
  }

  /** The kit element with its web spellings as the kit's own (cached per element, so memoized trees stay cached). */
  function kitElement(node) {
    const hit = node.$$spelled;
    if (hit !== undefined) return hit;
    const given = node.props;
    if (!given || !mayRespell(node.type.$$host, given)) return node;
    const props = kitSpellings(node.type.$$host, given);
    if (props === given) return node;
    return remember(node, "$$spelled", { $$v: 1, type: node.type, props, key: node.key, $$e: node.$$e });
  }

  /** The kit element an element written the web's way stands for (cached per element, so memoized trees stay cached). */
  function adaptElement(node) {
    const shared = formStack.length === 0 && textStack.length === 0;
    const hit = shared ? node.$$dom : undefined;
    if (hit !== undefined) return hit;
    const made = typeof node.type === "string" ? fromDom(node) : adaptHost(node);
    return shared ? remember(node, "$$dom", made) : made;
  }

  // ---------------------------------------------------------------- browser globals

  const storageText = (v) => (v === undefined ? null : typeof v === "string" ? v : JSON.stringify(v));
  /** `localStorage`, kept in the view's own storage (so it syncs like `useStorage`). */
  const localStorageShim = {
    getItem: (key) => storageText(stella.storage.get(String(key))),
    setItem: (key, value) => {
      stella.storage.set(String(key), String(value)).catch(() => {});
    },
    removeItem: (key) => {
      stella.storage.remove(String(key)).catch(() => {});
    },
    clear: () => {
      stella.storage.clear().catch(() => {});
    },
    key: (index) => {
      const keys = stella.storage.keys();
      return index >= 0 && index < keys.length ? keys[index] : null;
    },
    get length() {
      return stella.storage.keys().length;
    },
  };
  const sessionValues = new Map();
  const sessionStorageShim = {
    getItem: (key) => (sessionValues.has(String(key)) ? sessionValues.get(String(key)) : null),
    setItem: (key, value) => { sessionValues.set(String(key), String(value)); },
    removeItem: (key) => { sessionValues.delete(String(key)); },
    clear: () => sessionValues.clear(),
    key: (index) => Array.from(sessionValues.keys())[index] ?? null,
    get length() {
      return sessionValues.size;
    },
  };

  function headersOf(raw) {
    const lower = {};
    for (const k in raw || {}) lower[k.toLowerCase()] = raw[k];
    return {
      get: (name) => (hasOwn(lower, String(name).toLowerCase()) ? String(lower[String(name).toLowerCase()]) : null),
      has: (name) => hasOwn(lower, String(name).toLowerCase()),
      forEach: (fn) => { for (const k in lower) fn(lower[k], k); },
      entries: () => Object.keys(lower).map((k) => [k, lower[k]]),
      ...lower,
    };
  }

  /** The browser's `fetch`, through `stella.fetch` (no CORS; public internet only). */
  function fetchShim(input, init) {
    const url = typeof input === "string" ? input : input && typeof input.url === "string" ? input.url : String(input);
    const given = init || {};
    const out = {};
    if (given.method) out.method = String(given.method).toUpperCase();
    if (given.headers) {
      const headers = {};
      const raw = given.headers;
      if (Array.isArray(raw)) for (const pair of raw) headers[String(pair[0])] = String(pair[1]);
      else if (typeof raw.forEach === "function" && typeof raw.get === "function") raw.forEach((v, k) => { headers[k] = String(v); });
      else for (const k in raw) if (typeof raw[k] !== "function") headers[k] = String(raw[k]);
      out.headers = headers;
    }
    if (given.body !== undefined && given.body !== null) out.body = typeof given.body === "string" ? given.body : JSON.stringify(given.body);
    return stella.fetch(url, out).then((res) => ({
      ...res,
      headers: headersOf(res.headers),
      redirected: false,
      type: "basic",
      clone() {
        return this;
      },
      blob: () => Promise.reject(new Error("Views can read a response as text() or json().")),
      arrayBuffer: () => Promise.reject(new Error("Views can read a response as text() or json().")),
    }));
  }

  const noop = () => {};
  const windowShim = {
    get innerWidth() { return viewport.width; },
    get innerHeight() { return viewport.height; },
    get devicePixelRatio() { return 2; },
    localStorage: localStorageShim,
    sessionStorage: sessionStorageShim,
    fetch: fetchShim,
    addEventListener: noop,
    removeEventListener: noop,
    matchMedia: (query) => ({ matches: /prefers-color-scheme:\s*dark/.test(String(query)) ? !!theme.dark : false, media: String(query), addEventListener: noop, removeEventListener: noop, addListener: noop, removeListener: noop }),
    open: (url) => { stella.openUrl(String(url)).catch(() => {}); return null; },
    location: { href: "", pathname: "/", search: "", hash: "" },
    navigator: { language: "en-US", languages: ["en-US"], userAgent: "Stella Views" },
    alert: (message) => { stella.notify(String(message)).catch(() => {}); },
    FileReader: FileReaderShim,
    confirm: () => true,
  };
  // Getters, as the VM refuses objects that contain themselves.
  Object.defineProperty(windowShim, "window", { get: () => windowShim });
  Object.defineProperty(windowShim, "self", { get: () => windowShim });
  Object.defineProperty(windowShim, "globalThis", { get: () => windowShim });
  windowShim.setTimeout = (fn, ms, ...args) => setTimeout(fn, ms, ...args);
  windowShim.clearTimeout = (id) => clearTimeout(id);
  windowShim.setInterval = (fn, ms) => setInterval(fn, ms);
  windowShim.clearInterval = (id) => clearInterval(id);
  windowShim.requestAnimationFrame = (fn) => requestAnimationFrame(fn);
  windowShim.cancelAnimationFrame = (id) => cancelAnimationFrame(id);

  /** Globals a view gets besides the kit, under the names the web gives them. */
  const webGlobals = {
    fetch: fetchShim,
    localStorage: localStorageShim,
    sessionStorage: sessionStorageShim,
    window: windowShim,
    navigator: windowShim.navigator,
    alert: windowShim.alert,
    FileReader: FileReaderShim,
  };
