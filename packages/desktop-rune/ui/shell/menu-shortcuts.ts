import { useWindowKeys } from "./window-keys";

const platform = process.platform;
// Electron's roles (host/platform/native.ts): Reload and Force Reload, Close, and Quit except on Windows (Alt+F4 there).
const CHORDS = ["mod+r", "mod+shift+r", "mod+w", ...(platform === "win32" ? [] : ["mod+q"])];

/**
 * The application menu's Reload, Close and Quit shortcuts where Stella has no menu bar to carry
 * them (Linux and Windows: the engine binds menu shortcuts only to a native menu bar, and the
 * host sets none there), so Ctrl+R can still start a stuck window over.
 */
export function useMenuShortcuts(): void {
  useWindowKeys(
    CHORDS,
    (e) => {
      const desktop = window.desktop;
      if (!desktop) return false;
      if (e.chord === "mod+r" || e.chord === "mod+shift+r") desktop.ui.reload();
      else if (e.chord === "mod+w") desktop.window.close();
      else if (e.chord === "mod+q") desktop.ui.quit();
      else return false;
    },
    platform !== "darwin" && typeof window !== "undefined" && Boolean(window.desktop),
  );
}
