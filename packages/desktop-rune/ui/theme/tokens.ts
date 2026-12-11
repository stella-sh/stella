import { onPhone } from "../shell/phone";
import { deriveTokens, THEME_CSS_VARS, type ThemeColors, type ThemeTokens } from "@stella/theme";
import { hex, mix, mixOklch, over } from "./color";
import type { LookDefinition } from "../looks/types";

export type Shadow = { x: number; y: number; blur: number; spread?: number; color: string; inset?: boolean };
export type Gradient = { angle: number; stops: [number, string][] };

type ColorTokens = { [K in keyof ThemeTokens]: string } & {
  popover: string;
  popoverForeground: string;
  secondary: string;
  secondaryForeground: string;
  input: string;
  ring: string;
  interactiveForeground: string;
  destructiveForeground: string;
  danger: string;
  textMuted: string;
  surfaceBase: string;
  selectFillRaised: string;
  selectText: string;
  chart1: string;
  chart2: string;
  chart3: string;
  chart4: string;
  chart5: string;
  /** Opaque stops of `--overlay-surface-bg` (panel gradient over card over background). */
  overlayTop: string;
  overlayBottom: string;
  /** Opaque stops of `--glass-bg` (panel gradient over card). */
  glassTop: string;
  glassBottom: string;
  ghostHover: string;
  ghostPress: string;
  primaryHover: string;
  primaryPress: string;
  menuHighlight: string;
  scrim: string;
};

/** The system's accessibility display settings that change materials, and low-power hardware (`theme/accessibility.ts`). */
export type MaterialPrefs = {
  /** Reduce Transparency (or a contrast setting, which implies it) or low-power hardware: glass and translucent chrome draw as opaque surfaces. */
  solid: boolean;
  /** Increase Contrast or a high-contrast theme: those surfaces also get a stronger edge. */
  contrast: boolean;
};

export const GLASS_MATERIAL: MaterialPrefs = { solid: false, contrast: false };

export type Tokens = {
  themeId: string;
  dark: boolean;
  flat: boolean;
  material: MaterialPrefs;
  /** The theme's input colours, for what derives its own (gradient backdrop, previews). */
  colors: ThemeColors;
  c: ColorTokens;
  shadow: {
    subtle: Shadow[];
    sm: Shadow[];
    md: Shadow[];
    lg: Shadow[];
    xl: Shadow[];
    xsBorder: Shadow[];
    xsBorderFocus: Shadow[];
    overlay: Shadow[];
    overlayDrop: Shadow[];
    focusRing: Shadow[];
  };
  gradient: { overlay: Gradient; glass: Gradient; panel: Gradient; assistantBubble: Gradient };
  /** Every desktop-ui CSS custom property that is a colour, by its CSS name (`--text-strong`). */
  vars: Record<string, string>;
  /** The look these tokens are drawn in (`ui/looks`); absent for Stella's own. */
  look?: LookDefinition | null;
};

const s = (x: number, y: number, blur: number, color: string, spread = 0, inset = false): Shadow => ({ x, y, blur, spread, color: hex(color), inset });
const ring = (width: number, color: string): Shadow => s(0, 0, 0, color, width);

const vertical = (top: string, bottom: string): Gradient => ({ angle: 180, stops: [[0, top], [1, bottom]] });

const STATIC = {
  light: { chart: ["#0a84ff", "#34c759", "#ff9f0a", "#ff375f", "#bf5af2"] },
  dark: { chart: ["#0a84ff", "#30d158", "#ff9f0a", "#ff375f", "#bf5af2"] },
};

const DARK_SHADOWS_BASE = {
  subtle: [s(0, 1, 2, "rgba(0,0,0,0.3)")],
  sm: [s(0, 1, 2, "rgba(0,0,0,0.35)"), s(0, 1, 3, "rgba(0,0,0,0.3)")],
  md: [s(0, 1, 2, "rgba(0,0,0,0.4)"), s(0, 4, 12, "rgba(0,0,0,0.35)")],
  lg: [s(0, 2, 6, "rgba(0,0,0,0.45)"), s(0, 12, 32, "rgba(0,0,0,0.5)")],
  xl: [s(0, 4, 12, "rgba(0,0,0,0.5)"), s(0, 24, 56, "rgba(0,0,0,0.6)")],
  xsBorder: [ring(1, "rgba(255,255,255,0.08)"), s(0, 1, 2, "rgba(0,0,0,0.4)")],
  overlay: [ring(0.5, "rgba(0,0,0,0.5)"), s(0, 12, 36, "rgba(0,0,0,0.6)", -6)],
  overlayDrop: [s(0, 10, 24, "rgba(0,0,0,0.5)", -8)],
};

const LIGHT_SHADOWS_BASE = {
  subtle: [s(0, 1, 2, "rgba(0,0,0,0.04)")],
  sm: [s(0, 1, 2, "rgba(0,0,0,0.05)"), s(0, 1, 3, "rgba(0,0,0,0.05)")],
  md: [s(0, 1, 2, "rgba(0,0,0,0.05)"), s(0, 4, 12, "rgba(0,0,0,0.08)")],
  lg: [s(0, 2, 6, "rgba(0,0,0,0.06)"), s(0, 12, 32, "rgba(0,0,0,0.12)")],
  xl: [s(0, 4, 12, "rgba(0,0,0,0.08)"), s(0, 24, 56, "rgba(0,0,0,0.16)")],
  xsBorder: [ring(1, "rgba(0,0,0,0.08)"), s(0, 1, 2, "rgba(0,0,0,0.05)")],
  overlay: [ring(0.5, "rgba(0,0,0,0.06)"), s(0, 10, 30, "rgba(0,0,0,0.16)", -6)],
  overlayDrop: [s(0, 8, 22, "rgba(0,0,0,0.28)", -10)],
};

function shadows(dark: boolean, background: string, ringColor: string): Tokens["shadow"] {
  const base = dark ? DARK_SHADOWS_BASE : LIGHT_SHADOWS_BASE;
  const focus = [ring(2, background), ring(4, ringColor)];
  return {
    subtle: base.subtle,
    sm: base.sm,
    md: base.md,
    lg: base.lg,
    xl: base.xl,
    xsBorder: base.xsBorder,
    xsBorderFocus: [...base.xsBorder, ...focus],
    overlay: base.overlay,
    overlayDrop: base.overlayDrop,
    focusRing: focus,
  };
}

const camelVarCache = new Map<string, string>();
const camelToVar = (k: string) => {
  let hit = camelVarCache.get(k);
  if (hit === undefined) {
    hit = `--${k.replace(/[A-Z0-9]/g, (m) => `-${m.toLowerCase()}`)}`;
    camelVarCache.set(k, hit);
  }
  return hit;
};

const SCRIM_HEX = hex("rgba(0,0,0,0.35)");
const TOKENS_CACHE_MAX = 48;
const tokensCache = new Map<string, Tokens>();

function cloneShadowList(list: readonly Shadow[]): Shadow[] {
  const out = new Array<Shadow>(list.length);
  for (let i = 0; i < list.length; i++) out[i] = { ...list[i]! };
  return out;
}

function cloneGradient(g: Gradient): Gradient {
  const stops = new Array<[number, string]>(g.stops.length);
  for (let i = 0; i < g.stops.length; i++) {
    const s = g.stops[i]!;
    stops[i] = [s[0], s[1]];
  }
  return { angle: g.angle, stops };
}

function cloneTokens(src: Tokens): Tokens {
  return {
    themeId: src.themeId,
    dark: src.dark,
    flat: src.flat,
    material: { ...src.material },
    colors: { ...src.colors },
    c: { ...src.c },
    shadow: {
      subtle: cloneShadowList(src.shadow.subtle),
      sm: cloneShadowList(src.shadow.sm),
      md: cloneShadowList(src.shadow.md),
      lg: cloneShadowList(src.shadow.lg),
      xl: cloneShadowList(src.shadow.xl),
      xsBorder: cloneShadowList(src.shadow.xsBorder),
      xsBorderFocus: cloneShadowList(src.shadow.xsBorderFocus),
      overlay: cloneShadowList(src.shadow.overlay),
      overlayDrop: cloneShadowList(src.shadow.overlayDrop),
      focusRing: cloneShadowList(src.shadow.focusRing),
    },
    gradient: {
      overlay: cloneGradient(src.gradient.overlay),
      glass: cloneGradient(src.gradient.glass),
      panel: cloneGradient(src.gradient.panel),
      assistantBubble: cloneGradient(src.gradient.assistantBubble),
    },
    vars: { ...src.vars },
  };
}

function tokensCacheKey(themeId: string, colors: ThemeColors, dark: boolean, flat: boolean, material: MaterialPrefs): string {
  return `${themeId}\0${dark ? 1 : 0}\0${flat ? 1 : 0}\0${material.solid ? 1 : 0}\0${material.contrast ? 1 : 0}\0${colors.background}\0${colors.backgroundWeak}\0${colors.backgroundStrong}\0${colors.foreground}\0${colors.foregroundWeak}\0${colors.foregroundStrong}\0${colors.primary}\0${colors.primaryForeground}\0${colors.success}\0${colors.warning}\0${colors.error}\0${colors.info}\0${colors.interactive}\0${colors.border}\0${colors.borderWeak}\0${colors.borderStrong}\0${colors.card}\0${colors.cardForeground}\0${colors.muted}\0${colors.mutedForeground}\0${colors.accent}\0${colors.accentForeground}\0${colors.gradientAnchor ?? ""}`;
}

/** desktop-ui's whole token set for one theme, as `applyThemeToDocument` + index.css resolve it. */
export function buildTokens(input: { themeId: string; colors: ThemeColors; dark: boolean; flat: boolean; material?: MaterialPrefs }): Tokens {
  const { colors, dark, flat, themeId, material = GLASS_MATERIAL } = input;
  const cacheKey = tokensCacheKey(themeId, colors, dark, flat, material);
  const cached = tokensCache.get(cacheKey);
  if (cached) {
    tokensCache.delete(cacheKey);
    tokensCache.set(cacheKey, cached);
    return cloneTokens(cached);
  }
  const raw = deriveTokens(colors, dark, { flat });
  const t = {} as { [K in keyof ThemeTokens]: string };
  for (const k in raw) {
    const key = k as keyof ThemeTokens;
    t[key] = hex(raw[key]);
  }
  const chart = (dark ? STATIC.dark : STATIC.light).chart;
  const behindCard = over(t.card, t.background);
  const c: ColorTokens = {
    ...t,
    popover: t.card,
    popoverForeground: t.cardForeground,
    secondary: t.muted,
    secondaryForeground: t.foreground,
    input: t.border,
    ring: t.interactive,
    interactiveForeground: t.primaryForeground,
    destructiveForeground: t.primaryForeground,
    danger: t.destructive,
    textMuted: t.textWeak,
    surfaceBase: t.background,
    selectFillRaised: t.selectFill,
    selectText: t.textStrong,
    chart1: chart[0],
    chart2: chart[1],
    chart3: chart[2],
    chart4: chart[3],
    chart5: chart[4],
    overlayTop: over(t.panelSurfaceBgTop, behindCard),
    overlayBottom: over(t.panelSurfaceBgBottom, behindCard),
    glassTop: over(t.panelSurfaceBgTop, t.card),
    glassBottom: over(t.panelSurfaceBgBottom, t.card),
    ghostHover: mix(t.foreground, 6, "transparent"),
    ghostPress: mix(t.foreground, 10, "transparent"),
    primaryHover: mix(t.foreground, 10, t.primary),
    primaryPress: mix(t.foreground, 16, t.primary),
    menuHighlight: mix(t.foreground, 7, "transparent"),
    scrim: SCRIM_HEX,
  };
  // The phone app's dark page is true black, as the React Native app draws it (OLED); its surfaces keep the theme's.
  if (dark && onPhone()) {
    c.background = "#000000";
    c.surfaceBase = "#000000";
  }
  const vars: Record<string, string> = {};
  for (const [name, key] of THEME_CSS_VARS) vars[name] = t[key];
  for (const k in c) {
    const cssVar = camelToVar(k);
    if (!(cssVar in vars)) vars[cssVar] = c[k as keyof ColorTokens];
  }
  vars["--interactive"] = c.ring;
  vars["--success"] = t.success;
  vars["--warning"] = t.warning;
  vars["--text-error"] = t.destructive;
  vars["--diff-add"] = t.success;
  vars["--diff-del"] = t.destructive;
  vars["--sidebar"] = c.background;
  vars["--background"] = c.background;
  vars["--sidebar-foreground"] = t.foreground;
  vars["--sidebar-primary"] = t.primary;
  vars["--sidebar-accent"] = t.muted;
  vars["--sidebar-border"] = t.border;
  const built: Tokens = {
    themeId,
    dark,
    flat,
    material: { ...material },
    colors: { ...colors },
    c,
    shadow: shadows(dark, c.background, c.ring),
    gradient: {
      overlay: vertical(c.overlayTop, c.overlayBottom),
      glass: vertical(c.glassTop, c.glassBottom),
      panel: vertical(t.panelSurfaceBgTop, t.panelSurfaceBgBottom),
      assistantBubble: vertical(t.chatAssistantBubbleFillTop, t.chatAssistantBubbleFillBottom),
    },
    vars,
  };
  if (tokensCache.size >= TOKENS_CACHE_MAX) {
    const oldest = tokensCache.keys().next().value;
    if (oldest !== undefined) tokensCache.delete(oldest);
  }
  tokensCache.set(cacheKey, built);
  return cloneTokens(built);
}

const derived = new WeakMap<Tokens, Map<string, unknown>>();

/** A value computed once per token set (a component's own colour mixes), not on every render. */
export function derive<T>(t: Tokens, key: string, make: (t: Tokens) => T): T {
  let m = derived.get(t);
  if (!m) derived.set(t, (m = new Map()));
  if (!m.has(key)) m.set(key, make(t));
  return m.get(key) as T;
}

/** The page tone a surface shows: its fill laid over the page, as the eye sees it. */
export function assistantBubbleSurface(t: Tokens): string {
  return derive(t, "assistant-bubble-surface", (k) => over(k.c.chatAssistantBubbleFillTop, hex(k.c.background).slice(0, 7)));
}

// Steps from the surface, in percent of the text colour (or of white/black where named). They match the page's own
// steps from its canvas, a little firmer, because a surface already sits one step off the page.
const SURFACE_STEPS = {
  dark: { card: 6, inset: 20, muted: 8, borderWeak: 10, border: 16, borderStrong: 24, button: 13, buttonHover: 19 },
  light: { card: 72, inset: 6, muted: 5, borderWeak: 8, border: 13, borderStrong: 21, button: 8, buttonHover: 12 },
} as const;

/**
 * Tokens for controls drawn on a surface (an assistant bubble) instead of the page. The page's control fills are
 * one small step from the page canvas, which is about the bubble's own tone, so a secondary button, a card or a
 * border would vanish on it. Here every such fill steps from the surface itself; overlays (menus, dialogs) keep
 * the page tokens through `OffSurface`.
 */
export function tokensOnSurface(t: Tokens, surface: string): Tokens {
  const fill = hex(surface).slice(0, 7);
  return derive(t, `on-surface:${fill}`, (base) => {
    const c = base.c;
    const fg = c.textStrong;
    const s = base.dark ? SURFACE_STEPS.dark : SURFACE_STEPS.light;
    const card = base.dark ? mix(fg, s.card, fill) : mix("#ffffff", s.card, fill);
    const border = mix(fg, s.border, fill);
    const on: Partial<ColorTokens> = {
      background: fill,
      surfaceBase: fill,
      card,
      surfaceRaised: card,
      surfaceRaisedHover: mix(fg, base.dark ? 6 : 4, card),
      surfaceInset: base.dark ? mix("#000000", s.inset, fill) : mix(fg, s.inset, fill),
      muted: mix(fg, s.muted, fill),
      secondary: mix(fg, s.muted, fill),
      border,
      input: border,
      borderWeak: mix(fg, s.borderWeak, fill),
      borderBase: border,
      borderStrong: mix(fg, s.borderStrong, fill),
      buttonSecondaryBase: mix(fg, s.button, fill),
      buttonSecondaryHover: mix(fg, s.buttonHover, fill),
      selectFill: mixOklch(c.primary, 15, card),
    };
    const vars = { ...base.vars };
    for (const k in on) vars[camelToVar(k)] = on[k as keyof ColorTokens]!;
    return { ...base, c: { ...c, ...on }, vars };
  });
}
