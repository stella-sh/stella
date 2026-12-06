import {
  createContext,
  useContext,
  useEffect,
  useInsertionEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useCallback,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  getThemeById,
  defaultTheme,
  deriveTokens,
  migrateLegacyThemeId,
  parseTheme,
  registerTheme,
  resolveThemeColors,
  subscribeThemes,
  getThemesSnapshot,
  type Theme,
  type ThemeColors,
  type ThemeTokens,
  THEME_CSS_VARS,
} from "@stella/theme";
import { uiState } from "../platform/ui-state";

type ColorMode = "light" | "dark" | "system";
type GradientMode = "soft" | "flat";
type GradientColor = "relative" | "strong";

interface ThemeReadValue {
  theme: Theme;
  themeId: string;
  selectedThemeId: string;
  colorMode: ColorMode;
  resolvedColorMode: "light" | "dark";
  forcedMode?: "light" | "dark";
  flat: boolean;
  gradientMode: GradientMode;
  gradientColor: GradientColor;
  colors: ThemeColors;
  themes: readonly Theme[];
}

interface ThemeControlValue {
  setTheme: (id: string) => void;
  setColorMode: (mode: ColorMode) => void;
  setGradientMode: (mode: GradientMode) => void;
  setGradientColor: (color: GradientColor) => void;
  previewTheme: (id: string) => void;
  cancelThemePreview: () => void;
  previewGradientMode: (mode: GradientMode) => void;
  cancelGradientModePreview: () => void;
  previewGradientColor: (color: GradientColor) => void;
  cancelGradientColorPreview: () => void;
  cancelPreview: () => void;
}

const ThemeReadContext = createContext<ThemeReadValue | null>(null);
const ThemeControlContext = createContext<ThemeControlValue | null>(null);

const THEME_STORAGE_KEY = "stella-theme-id";
const CUSTOM_BASE_STORAGE_KEY = "stella-custom-base";
const COLOR_MODE_STORAGE_KEY = "stella-color-mode";
const GRADIENT_MODE_STORAGE_KEY = "stella-gradient-mode";
const GRADIENT_COLOR_STORAGE_KEY = "stella-gradient-color";

function defaultColorMode(): ColorMode {
  if (!window.desktop) return "dark";
  return uiState.getItem("stella-onboarding-complete") === "true" ? "dark" : "system";
}

/** Read by the Rune host: held launch frames are released only once the committed theme used the real system appearance. */
const COMMITTED_SYSTEM_APPEARANCE = Symbol.for("stella.rune.committedSystemAppearance");

function getSystemColorMode(): "light" | "dark" {
  return window.matchMedia("(prefers-color-scheme: dark)").matches
    ? "dark"
    : "light";
}

const migrateThemeId = migrateLegacyThemeId;
function readLegacyForcedAppearance(): "light" | "dark" | null {
  const stored = uiState.getItem(THEME_STORAGE_KEY);
  if (stored === "light" || stored === "dark") return stored;
  const base = uiState.getItem(CUSTOM_BASE_STORAGE_KEY);
  if (base === "light" || base === "dark") return base;
  return null;
}


type AppliedDocState = {
  tokens: ThemeTokens;
  isDark: boolean;
  themeId: string;
  baseThemeId?: string;
};

const lastAppliedByRoot = new WeakMap<Element, AppliedDocState>();

function allThemeCssVarsEqual(a: ThemeTokens, b: ThemeTokens): boolean {
  if (a === b) return true;
  for (const [, key] of THEME_CSS_VARS) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}

function applyThemeToDocument(
  colors: ThemeColors,
  isDark: boolean,
  flat: boolean,
  themeId: string,
  baseThemeId?: string,
) {
  const root = document.documentElement;
  const tokens = deriveTokens(colors, isDark, { flat });
  const prev = lastAppliedByRoot.get(root);
  if (
    prev &&
    prev.isDark === isDark &&
    prev.themeId === themeId &&
    prev.baseThemeId === baseThemeId &&
    allThemeCssVarsEqual(prev.tokens, tokens)
  ) {
    return;
  }
  lastAppliedByRoot.set(root, { tokens, isDark, themeId, baseThemeId });

  root.classList.toggle("dark", isDark);
  root.dataset.theme = themeId;
  if (baseThemeId && baseThemeId !== themeId) {
    root.dataset.baseTheme = baseThemeId;
  } else {
    delete root.dataset.baseTheme;
  }
  root.style.setProperty("color-scheme", isDark ? "dark" : "light");

  for (const [cssVar, key] of THEME_CSS_VARS) {
    root.style.setProperty(cssVar, tokens[key]);
  }
}

function readStorage<T extends string>(key: string, fallback: T): T {
  return (uiState.getItem(key) as T) ?? fallback;
}

interface PersistedThemeState {
  themeId: string;
  customBase: string | null;
  colorMode: ColorMode;
  gradientMode: GradientMode;
  gradientColor: GradientColor;
  systemMode: "light" | "dark";
  setThemeId: (id: string) => void;
  setCustomBase: (id: string) => void;
  setColorMode: (mode: ColorMode) => void;
  setGradientMode: (mode: GradientMode) => void;
  setGradientColor: (color: GradientColor) => void;
}

function useThemePersistence(clearPreviews: () => void): PersistedThemeState {
  const [themeId, setThemeIdRaw] = useState(() =>
    migrateThemeId(readStorage(THEME_STORAGE_KEY, defaultTheme.id)),
  );
  const [customBase, setCustomBaseRaw] = useState<string | null>(() =>
    migrateThemeId(uiState.getItem(CUSTOM_BASE_STORAGE_KEY)),
  );
  const [colorMode, setColorModeRaw] = useState<ColorMode>(
    () =>
      readLegacyForcedAppearance() ??
      readStorage<ColorMode>(COLOR_MODE_STORAGE_KEY, defaultColorMode()),
  );
  const [gradientMode, setGradientModeRaw] = useState(() =>
    readStorage<GradientMode>(GRADIENT_MODE_STORAGE_KEY, "soft"),
  );
  const [gradientColor, setGradientColorRaw] = useState(() =>
    readStorage<GradientColor>(GRADIENT_COLOR_STORAGE_KEY, "relative"),
  );
  const [systemMode, setSystemMode] = useState<"light" | "dark">(
    getSystemColorMode,
  );

  useEffect(() => {
    if (!window.desktop) return;
    if (!window.desktop.theme.listInstalled) return;
    window.desktop.theme
      .listInstalled()
      .then((installed) => {
        for (const file of installed) {
          const theme = parseTheme(file);
          if (theme) registerTheme(theme);
        }
      })
      .catch((err) => {
        console.debug(
          "[theme] Failed to load installed themes:",
          (err as Error).message,
        );
      });
  }, []);

  useInsertionEffect(() => {
    (globalThis as Record<symbol, unknown>)[COMMITTED_SYSTEM_APPEARANCE] = { dark: systemMode === "dark" };
  }, [systemMode]);

  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const handler = (e: MediaQueryListEvent) =>
      setSystemMode(e.matches ? "dark" : "light");
    mq.addEventListener("change", handler);
    setSystemMode(mq.matches ? "dark" : "light");
    return () => mq.removeEventListener("change", handler);
  }, []);

  useEffect(() => {
    const legacy = readLegacyForcedAppearance();
    if (!legacy) return;
    const rawTheme = uiState.getItem(THEME_STORAGE_KEY);
    if (rawTheme === "light" || rawTheme === "dark")
      uiState.setItem(THEME_STORAGE_KEY, "default");
    const rawBase = uiState.getItem(CUSTOM_BASE_STORAGE_KEY);
    if (rawBase === "light" || rawBase === "dark")
      uiState.setItem(CUSTOM_BASE_STORAGE_KEY, "default");
    uiState.setItem(COLOR_MODE_STORAGE_KEY, legacy);
    setColorModeRaw(legacy);
  }, []);

  useEffect(() => {
    if (uiState.getItem(COLOR_MODE_STORAGE_KEY) === null) {
      uiState.setItem(COLOR_MODE_STORAGE_KEY, colorMode);
    }
  }, [colorMode]);

  useEffect(() => {
    return uiState.onExternalChange((key, value) => {
      if (key === THEME_STORAGE_KEY && value) {
        setThemeIdRaw(migrateThemeId(value));
        clearPreviews();
      } else if (key === CUSTOM_BASE_STORAGE_KEY && value) {
        setCustomBaseRaw(migrateThemeId(value));
        clearPreviews();
      } else if (key === COLOR_MODE_STORAGE_KEY && value)
        setColorModeRaw(value as ColorMode);
      else if (key === GRADIENT_MODE_STORAGE_KEY && value) {
        setGradientModeRaw(value as GradientMode);
        clearPreviews();
      } else if (key === GRADIENT_COLOR_STORAGE_KEY && value) {
        setGradientColorRaw(value as GradientColor);
        clearPreviews();
      }
    });
  }, [clearPreviews]);

  const setThemeId = useCallback((id: string) => {
    setThemeIdRaw(id);
    uiState.setItem(THEME_STORAGE_KEY, id);
  }, []);
  const setCustomBase = useCallback((id: string) => {
    setCustomBaseRaw(id);
    uiState.setItem(CUSTOM_BASE_STORAGE_KEY, id);
  }, []);
  const setColorMode = useCallback((mode: ColorMode) => {
    setColorModeRaw(mode);
    uiState.setItem(COLOR_MODE_STORAGE_KEY, mode);
  }, []);
  const setGradientMode = useCallback((mode: GradientMode) => {
    setGradientModeRaw(mode);
    uiState.setItem(GRADIENT_MODE_STORAGE_KEY, mode);
  }, []);
  const setGradientColor = useCallback((color: GradientColor) => {
    setGradientColorRaw(color);
    uiState.setItem(GRADIENT_COLOR_STORAGE_KEY, color);
  }, []);

  return {
    themeId,
    customBase,
    colorMode,
    gradientMode,
    gradientColor,
    systemMode,
    setThemeId,
    setCustomBase,
    setColorMode,
    setGradientMode,
    setGradientColor,
  };
}

interface ThemePreviewState {
  previewThemeId: string | null;
  previewGradientMode: GradientMode | null;
  previewGradientColor: GradientColor | null;
  setPreviewTheme: (id: string) => void;
  cancelThemePreview: () => void;
  setPreviewGradientMode: (mode: GradientMode) => void;
  cancelGradientModePreview: () => void;
  setPreviewGradientColor: (color: GradientColor) => void;
  cancelGradientColorPreview: () => void;
  clearAll: () => void;
}

function useThemePreview(): ThemePreviewState {
  const [previewThemeId, setPreviewThemeId] = useState<string | null>(null);
  const [previewGradientMode, setPreviewGradientModeRaw] =
    useState<GradientMode | null>(null);
  const [previewGradientColor, setPreviewGradientColorRaw] =
    useState<GradientColor | null>(null);

  const setPreviewTheme = useCallback((id: string) => {
    if (getThemeById(id)) setPreviewThemeId(id);
  }, []);
  const cancelThemePreview = useCallback(() => setPreviewThemeId(null), []);
  const setPreviewGradientMode = useCallback(
    (mode: GradientMode) => setPreviewGradientModeRaw(mode),
    [],
  );
  const cancelGradientModePreview = useCallback(
    () => setPreviewGradientModeRaw(null),
    [],
  );
  const setPreviewGradientColor = useCallback(
    (color: GradientColor) => setPreviewGradientColorRaw(color),
    [],
  );
  const cancelGradientColorPreview = useCallback(
    () => setPreviewGradientColorRaw(null),
    [],
  );
  const clearAll = useCallback(() => {
    setPreviewThemeId(null);
    setPreviewGradientModeRaw(null);
    setPreviewGradientColorRaw(null);
  }, []);

  return {
    previewThemeId,
    previewGradientMode,
    previewGradientColor,
    setPreviewTheme,
    cancelThemePreview,
    setPreviewGradientMode,
    cancelGradientModePreview,
    setPreviewGradientColor,
    cancelGradientColorPreview,
    clearAll,
  };
}

export function ThemeProvider({ children }: { children: ReactNode }) {
  const preview = useThemePreview();
  const persisted = useThemePersistence(preview.clearAll);
  const availableThemes = useSyncExternalStore(
    subscribeThemes,
    getThemesSnapshot,
    getThemesSnapshot,
  );

  const customTheme = getThemeById("custom");
  const customPopulated = customTheme?.populated === true;

  const customBaseId =
    persisted.customBase && getThemeById(persisted.customBase)
      ? persisted.customBase
      : persisted.themeId !== "custom" && getThemeById(persisted.themeId)
        ? persisted.themeId
        : (customTheme?.base ?? defaultTheme.id);

  const effectiveActiveId = customPopulated ? persisted.themeId : "custom";
  const selectedThemeId = customPopulated ? persisted.themeId : customBaseId;

  const activeThemeId = preview.previewThemeId ?? effectiveActiveId;
  const theme = getThemeById(activeThemeId) ?? defaultTheme;
  const userResolvedColorMode =
    persisted.colorMode === "system"
      ? persisted.systemMode
      : persisted.colorMode;
  const inheritedBaseId = theme.id === "custom" ? customBaseId : theme.base;
  const inheritedBaseTheme = inheritedBaseId ? getThemeById(inheritedBaseId) : undefined;
  const resolved = useMemo(
    () =>
      resolveThemeColors(
        theme,
        userResolvedColorMode === "dark",
        inheritedBaseTheme ?? inheritedBaseId,
      ),
    [theme, userResolvedColorMode, inheritedBaseTheme, inheritedBaseId],
  );
  const { colors, baseThemeId, forcedMode, flat } = resolved;
  const resolvedColorMode = forcedMode ?? userResolvedColorMode;
  const effectiveGradientMode = flat
    ? "flat"
    : (preview.previewGradientMode ?? persisted.gradientMode);
  const effectiveGradientColor =
    preview.previewGradientColor ?? persisted.gradientColor;

  const { themeId: rawThemeId, setCustomBase, setThemeId } = persisted;
  useEffect(() => {
    if (customPopulated) return;
    if (rawThemeId === "custom") return;
    setCustomBase(rawThemeId);
    setThemeId("custom");
  }, [customPopulated, rawThemeId, setCustomBase, setThemeId]);

  useLayoutEffect(() => {
    applyThemeToDocument(
      colors,
      resolvedColorMode === "dark",
      flat,
      theme.id,
      baseThemeId,
    );
  }, [colors, resolvedColorMode, flat, theme.id, baseThemeId]);

  const readValue = useMemo<ThemeReadValue>(
    () => ({
      theme,
      themeId: effectiveActiveId,
      selectedThemeId,
      colorMode: persisted.colorMode,
      resolvedColorMode,
      forcedMode,
      flat,
      gradientMode: effectiveGradientMode,
      gradientColor: effectiveGradientColor,
      colors,
      themes: availableThemes,
    }),
    [
      theme,
      effectiveActiveId,
      selectedThemeId,
      persisted.colorMode,
      resolvedColorMode,
      forcedMode,
      flat,
      effectiveGradientMode,
      effectiveGradientColor,
      colors,
      availableThemes,
    ],
  );

  const {
    setColorMode: persistedSetColorMode,
    setGradientMode: persistedSetGradientMode,
    setGradientColor: persistedSetGradientColor,
  } = persisted;
  const {
    setPreviewTheme,
    cancelThemePreview,
    setPreviewGradientMode,
    cancelGradientModePreview,
    setPreviewGradientColor,
    cancelGradientColorPreview,
    clearAll,
  } = preview;
  const rawThemeIdRef = useRef(rawThemeId);
  rawThemeIdRef.current = rawThemeId;
  const customPopulatedRef = useRef(customPopulated);
  customPopulatedRef.current = customPopulated;

  const controlValue = useMemo<ThemeControlValue>(
    () => ({
      setTheme: (id: string) => {
        if (customPopulatedRef.current) {
          setThemeId(id);
        } else {
          setCustomBase(id);
          if (rawThemeIdRef.current !== "custom") setThemeId("custom");
        }
        cancelThemePreview();
      },
      setColorMode: persistedSetColorMode,
      setGradientMode: (mode: GradientMode) => {
        persistedSetGradientMode(mode);
        cancelGradientModePreview();
      },
      setGradientColor: (color: GradientColor) => {
        persistedSetGradientColor(color);
        cancelGradientColorPreview();
      },
      previewTheme: setPreviewTheme,
      cancelThemePreview,
      previewGradientMode: setPreviewGradientMode,
      cancelGradientModePreview,
      previewGradientColor: setPreviewGradientColor,
      cancelGradientColorPreview,
      cancelPreview: clearAll,
    }),
    [
      setThemeId,
      setCustomBase,
      persistedSetColorMode,
      persistedSetGradientMode,
      persistedSetGradientColor,
      setPreviewTheme,
      cancelThemePreview,
      setPreviewGradientMode,
      cancelGradientModePreview,
      setPreviewGradientColor,
      cancelGradientColorPreview,
      clearAll,
    ],
  );

  return (
    <ThemeReadContext.Provider value={readValue}>
      <ThemeControlContext.Provider value={controlValue}>
        {children}
      </ThemeControlContext.Provider>
    </ThemeReadContext.Provider>
  );
}

export function useTheme(): ThemeReadValue {
  const context = useContext(ThemeReadContext);
  if (!context) {
    throw new Error("useTheme must be used within a ThemeProvider");
  }
  return context;
}

export function useThemeControl(): ThemeControlValue {
  const context = useContext(ThemeControlContext);
  if (!context) {
    throw new Error("useThemeControl must be used within a ThemeProvider");
  }
  return context;
}
