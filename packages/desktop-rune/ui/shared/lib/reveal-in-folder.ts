import { translateNow as t } from "@/shared/i18n";

const platform = (): string =>
  window.desktop?.platform ??
  (/Mac/i.test(navigator.platform) ? "darwin" : "linux");

export const revealLabel = (): string => {
  const os = platform();
  if (os === "darwin") return t("contextMenu.showInFinder");
  if (os === "win32") return t("contextMenu.showInExplorer");
  return t("contextMenu.showInFolder");
};

export const revealInFolder = (path: string): void => {
  window.desktop?.system?.showItemInFolder?.(path);
};
