import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { app } from "../host/platform/index.ts";
import { PUBLIC_DIR } from "./app-paths.js";
import {
  STELLA_DEV_APP_NAME,
  STELLA_WINDOWS_APP_USER_MODEL_ID,
  STELLA_WINDOWS_DEV_APP_USER_MODEL_ID,
} from "./bootstrap/constants.js";

/**
 * Windows shows a toast from an app without a package only when its AppUserModelID is known: a Start-menu shortcut
 * carrying the id (the launcher's Stella.lnk, for the installed product) or a
 * `HKEY_CURRENT_USER\Software\Classes\AppUserModelId\<id>` key that names it. Without either, the toast is accepted
 * and never appears. A copy run from a checkout has no shortcut, so it names its own id here.
 */
const registerDevToastIdentity = () => {
  const key = `HKCU\\Software\\Classes\\AppUserModelId\\${STELLA_WINDOWS_DEV_APP_USER_MODEL_ID}`;
  const icon = path.join(PUBLIC_DIR, "stella-app-icon.png");
  const values: Array<[string, string]> = [["DisplayName", STELLA_DEV_APP_NAME], ...(existsSync(icon) ? [["IconUri", icon] as [string, string]] : [])];
  for (const [name, value] of values) {
    execFile("reg.exe", ["add", key, "/v", name, "/t", "REG_SZ", "/d", value, "/f"], { windowsHide: true }, (error) => {
      if (error) console.error(`[notification] couldn't name ${STELLA_WINDOWS_DEV_APP_USER_MODEL_ID} for toasts (${name}): ${error.message}`);
    });
  }
};

export const applyWindowsIdentity = (options: { isInstalledProduct: boolean }) => {
  if (!options.isInstalledProduct) registerDevToastIdentity();
  app.setAppUserModelId(
    options.isInstalledProduct
      ? STELLA_WINDOWS_APP_USER_MODEL_ID
      : STELLA_WINDOWS_DEV_APP_USER_MODEL_ID,
  );
};
