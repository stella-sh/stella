import { dialog, shell } from "../../host/platform/index.ts";
import fs from "node:fs/promises";
import path from "node:path";

import type { ExternalOpeners } from "@stella/contracts/desktop/external-openers";
import { isCloudWorkspacePath } from "@stella/contracts/cloud-world-paths";
import { localPathNotFoundText } from "@stella/contracts/device-files";
import { localDriveTarget, readyDriveFile } from "../services/drive-files.js";
import { t } from "../services/i18n-service.js";
import { linuxAppsFor, openWithLinuxApp } from "../services/linux-open-with.js";

const localPathMissingError = async (
  filePath: string,
): Promise<string | null> => {
  if (!path.isAbsolute(filePath)) return null;
  const target = path.resolve(filePath);
  if (await fs.stat(target).then(() => true, () => false)) return null;
  const parentIsHere = await fs
    .stat(path.dirname(target))
    .then((stats) => stats.isDirectory(), () => false);
  return localPathNotFoundText(target, parentIsHere, t);
};

/** Linux menus are drawn with their submenus unfolded in place. */
const MAX_LISTED_APPS = process.platform === "linux" ? 5 : 12;

/** Apps a menu has offered this session: `openWithExternal` starts nothing else. */
const offered = new Set<string>();

const offer = async (filePath: string): Promise<ExternalOpeners> => {
  const apps: Array<{ name: string; path: string; default?: boolean }> = process.platform === "linux" ? await linuxAppsFor(filePath) : await shell.appsFor(filePath);
  const listed = [...apps]
    .sort((a, b) => Number(b.default ?? false) - Number(a.default ?? false))
    .slice(0, MAX_LISTED_APPS);
  for (const app of listed) offered.add(app.path);
  return { apps: listed.map((app) => ({ id: app.path, label: app.name })), choose: process.platform !== "linux" };
};

const resultOf = (error: string | null | undefined): { ok: boolean; error?: string } => (error ? { ok: false, error } : { ok: true });

const openWithChosenMacApp = async (filePath: string): Promise<string | null> => {
  const picked = await dialog.showOpenDialog({ defaultPath: "/Applications", filters: [{ name: "Applications", extensions: ["app"] }], properties: ["openFile"] });
  const app = picked.canceled ? undefined : picked.filePaths[0];
  return app ? await shell.openPathsWith(app, [filePath]) : null;
};

const asTrimmedString = (value: unknown) =>
  typeof value === "string" ? value.trim() : "";

const readyFile = async (filePathArg: string): Promise<{ filePath: string } | { ok: false; error: string }> => {
  const filePath = localDriveTarget(asTrimmedString(filePathArg));
  if (!filePath) return { ok: false, error: "Missing file path." };
  if (isCloudWorkspacePath(filePath)) return { ok: false, error: t("deviceFiles.cloudWorkspace") };
  const missing = (await readyDriveFile(filePath)) ?? (await localPathMissingError(filePath));
  return missing ? { ok: false, error: missing } : { filePath };
};

export const createExternalOpenerApi = () => ({
  system: {
    listExternalOpeners: async (filePathArg: string): Promise<ExternalOpeners> => {
      const filePath = localDriveTarget(asTrimmedString(filePathArg));
      return path.isAbsolute(filePath) ? await offer(filePath) : { apps: [], choose: false };
    },
    /** Opens the file in one of the apps `listExternalOpeners` gave, or (null) in one the user picks. */
    openWithExternal: async (filePathArg: string, appId: string | null): Promise<{ ok: boolean; error?: string }> => {
      const ready = await readyFile(filePathArg);
      if (!("filePath" in ready)) return ready;
      if (appId === null) {
        return resultOf(process.platform === "darwin" ? await openWithChosenMacApp(ready.filePath) : await shell.chooseAppFor(ready.filePath));
      }
      if (!offered.has(appId)) return { ok: false, error: "Unknown app." };
      return resultOf(process.platform === "linux" ? await openWithLinuxApp(appId, ready.filePath) : await shell.openPathsWith(appId, [ready.filePath]));
    },
    openPath: async (filePathArg: string): Promise<{ ok: boolean; error?: string }> => {
      const ready = await readyFile(filePathArg);
      return "filePath" in ready ? resultOf(await shell.openPath(ready.filePath)) : ready;
    },
  },
});