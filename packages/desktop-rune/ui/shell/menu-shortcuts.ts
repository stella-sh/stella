import { useWindowKeys } from "./window-keys";

const platform = process.platform;
const CHORDS = ["mod+r", "mod+shift+r", "mod+w", ...(platform === "win32" ? [] : ["mod+q"])];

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
