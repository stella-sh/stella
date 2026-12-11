import { createContext, useContext, useEffect, useMemo, useRef, useSyncExternalStore, type ReactNode } from "react";
import { defaultTheme, getThemeById, resolveThemeColors } from "@stella/theme";
import { ThemeProvider as StellaThemeProvider, useTheme } from "@/context/theme-context";
import { engine } from "../kit/engine";
import { loadFonts } from "./fonts";
import { buildTokens, GLASS_MATERIAL, tokensOnSurface, type MaterialPrefs, type Tokens } from "./tokens";
import { useMaterialPrefs } from "./accessibility";
import { lookTokens, useLookRevision, useWornLook } from "../looks/worn";

const TokensContext = createContext<Tokens | null>(null);
const AppTokensContext = createContext<Tokens | null>(null);

let windowDarkMode: boolean | undefined;
const windowDarkListeners = new Set<() => void>();
const publishWindowDarkMode = (dark: boolean) => {
  if (windowDarkMode === dark) return;
  windowDarkMode = dark;
  for (const listener of windowDarkListeners) listener();
};

const subscribeWindowDarkMode = (cb: () => void) => {
  windowDarkListeners.add(cb);
  return () => windowDarkListeners.delete(cb);
};
const readWindowDarkMode = () => windowDarkMode;

/** The active resolved dark mode published by the window's `ThemeProvider` (for `Root` window chrome). */
export function useWindowDarkMode(): boolean | undefined {
  return useSyncExternalStore(subscribeWindowDarkMode, readWindowDarkMode, readWindowDarkMode);
}

/** Seconds a theme or colour-mode switch springs its colours over. */
export const THEME_SPRING = 0.3;

function useSpringOnChange(tokens: Tokens, windowRoot = false) {
  const last = useRef<Tokens | null>(null);
  if (last.current !== tokens) {
    if (last.current) engine.colorMotion(THEME_SPRING);
    if (windowRoot && last.current?.c.background !== tokens.c.background) engine.background(tokens.c.background);
    if (windowRoot && last.current?.dark !== tokens.dark) engine.webviewColorScheme(tokens.dark);
    last.current = tokens;
  }
  useEffect(() => {
    if (windowRoot) publishWindowDarkMode(tokens.dark);
  }, [windowRoot, tokens.dark]);
}

function TokensFromTheme({ children }: { children: ReactNode }) {
  const { theme, colors, resolvedColorMode, flat } = useTheme();
  const material = useMaterialPrefs();
  const { look, pending } = useWornLook();
  const revision = useLookRevision(look);
  const tokens = useMemo(() => {
    const base = { themeId: theme.id, colors, dark: resolvedColorMode === "dark", flat, material };
    return look ? lookTokens(look, base) : buildTokens(base);
  }, [theme.id, colors, resolvedColorMode, flat, material, look, revision]);
  useSpringOnChange(tokens, true);
  // A kept look's module is not in yet (the first frames of a launch): nothing draws until it is, so Stella never shows as itself first.
  if (pending) return null;
  return (
    <AppTokensContext.Provider value={tokens}>
      <TokensContext.Provider value={tokens}>{children}</TokensContext.Provider>
    </AppTokensContext.Provider>
  );
}

/**
 * The app's theme: desktop-ui's ThemeProvider (theme id, colour mode incl. system, custom base,
 * previews, persistence) resolved into the kit's tokens, and Stella's fonts registered.
 */
export function ThemeProvider({ children }: { children: ReactNode }) {
  loadFonts();
  return (
    <StellaThemeProvider>
      <TokensFromTheme>{children}</TokensFromTheme>
    </StellaThemeProvider>
  );
}

/** The user's theme for UI drawn beside a window's app rather than inside it (host pop-up menus), without the window-level effects. */
export function UserTheme({ children }: { children: ReactNode }) {
  return (
    <StellaThemeProvider>
      <OwnTokens>{children}</OwnTokens>
    </StellaThemeProvider>
  );
}

function OwnTokens({ children }: { children: ReactNode }) {
  const { theme, colors, resolvedColorMode, flat } = useTheme();
  const dark = resolvedColorMode === "dark";
  const material = useMaterialPrefs();
  const tokens = useMemo(() => buildTokens({ themeId: theme.id, colors, dark, flat, material }), [theme.id, colors, dark, flat, material]);
  return (
    <AppTokensContext.Provider value={tokens}>
      <TokensContext.Provider value={tokens}>{children}</TokensContext.Provider>
    </AppTokensContext.Provider>
  );
}

/** Tokens for a fixed theme and mode, independent of the user's choice (previews, gallery). */
export function tokensFor(themeId: string, mode: "light" | "dark", customBase = "default", material: MaterialPrefs = GLASS_MATERIAL): Tokens {
  const requested = getThemeById(themeId) ?? defaultTheme;
  const theme = requested.id === "custom" && !requested.populated ? (getThemeById(customBase) ?? requested) : requested;
  const resolved = resolveThemeColors(theme, mode === "dark", theme.id === "custom" ? customBase : undefined);
  const dark = (resolved.forcedMode ?? mode) === "dark";
  return buildTokens({ themeId: theme.id, colors: resolved.colors, dark, flat: resolved.flat, material });
}

export function ThemeScope({ themeId, mode, customBase, children }: { themeId: string; mode: "light" | "dark"; customBase?: string; children: ReactNode }) {
  loadFonts();
  const material = useMaterialPrefs();
  const tokens = useMemo(() => tokensFor(themeId, mode, customBase, material), [themeId, mode, customBase, material]);
  useSpringOnChange(tokens);
  return <TokensContext.Provider value={tokens}>{children}</TokensContext.Provider>;
}

/** Its children in `mode` with the user's own theme: glass chrome that takes the other mode while what is behind it calls for that. */
export function ModeScope({ mode, children }: { mode: "light" | "dark"; children: ReactNode }) {
  const outer = useTokens();
  const { selectedThemeId } = useTheme();
  const tokens = useMemo(() => {
    if (outer.dark === (mode === "dark")) return outer;
    const look = outer.look;
    // A look keeps its own colours in the other mode when it draws that mode, and stays as it is when it doesn't.
    if (look?.palette) return look.modes.includes(mode) ? lookTokens(look, { themeId: outer.themeId, colors: outer.colors, dark: mode === "dark", flat: outer.flat, material: outer.material }) : outer;
    const plain = tokensFor(selectedThemeId, mode, undefined, outer.material);
    return look ? lookTokens(look, { themeId: plain.themeId, colors: plain.colors, dark: plain.dark, flat: plain.flat, material: plain.material }) : plain;
  }, [outer, selectedThemeId, mode]);
  useSpringOnChange(tokens);
  return <TokensContext.Provider value={tokens}>{children}</TokensContext.Provider>;
}

const SurfaceOuterContext = createContext<Tokens | null>(null);

/** Controls inside take their fills from `fill` (a chat bubble), not from the page. */
export function SurfaceScope({ fill, children }: { fill: string; children: ReactNode }) {
  const outer = useTokens();
  const tokens = useMemo(() => tokensOnSurface(outer, fill), [outer, fill]);
  return (
    <SurfaceOuterContext.Provider value={outer}>
      <TokensContext.Provider value={tokens}>{children}</TokensContext.Provider>
    </SurfaceOuterContext.Provider>
  );
}

/** For overlays opened from inside a `SurfaceScope` (dialogs, popovers): they float over the page again. */
export function OffSurface({ children }: { children: ReactNode }) {
  const outer = useContext(SurfaceOuterContext);
  if (!outer) return <>{children}</>;
  return (
    <SurfaceOuterContext.Provider value={null}>
      <TokensContext.Provider value={outer}>{children}</TokensContext.Provider>
    </SurfaceOuterContext.Provider>
  );
}

/** Back to the app's own theme and mode inside a `ModeScope` (a menu opened from glass chrome that took the other mode). */
export function AppModeScope({ children }: { children: ReactNode }) {
  const app = useContext(AppTokensContext);
  if (!app) return <>{children}</>;
  return <TokensContext.Provider value={app}>{children}</TokensContext.Provider>;
}

/** Stella's own tokens for the user's theme, in the mode being drawn, whatever look is worn: for the few pieces that stay Stella under every look (the try-on pill). */
export function useOwnTokens(): Tokens {
  const worn = useTokens();
  const { selectedThemeId } = useTheme();
  return useMemo(() => (worn.look ? tokensFor(selectedThemeId, worn.dark ? "dark" : "light", undefined, worn.material) : worn), [worn, selectedThemeId]);
}

let fallback: Tokens | null = null;

export function useTokens(): Tokens {
  const t = useContext(TokensContext);
  if (t) return t;
  return (fallback ??= tokensFor("custom", "light"));
}
