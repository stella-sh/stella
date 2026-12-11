import { translateNow as t } from "@/shared/i18n";

const platform = (): string =>
  window.desktop?.platform ??
  (/Mac/i.test(navigator.platform) ? "darwin" : "linux");

/** "Show in Finder" / "Show in File Explorer" / "Open containing folder", for this computer's OS. */
export const revealLabel = (): string => {
  const os = platform();
  if (os === "darwin") return t("contextMenu.showInFinder");
  if (os === "win32") return t("contextMenu.showInExplorer");
  return t("contextMenu.showInFolder");
};

/** Shows the file selected in the OS file manager (Finder, Explorer, or the desktop's own via the FileManager portal). */
export const revealInFolder = (path: string): void => {
  window.desktop?.system?.showItemInFolder?.(path);
};
