import { app } from "../host/platform/index.ts";
import {
  STELLA_WINDOWS_APP_USER_MODEL_ID,
  STELLA_WINDOWS_DEV_APP_USER_MODEL_ID,
} from "./bootstrap/constants.js";

export const applyWindowsIdentity = (options: { isInstalledProduct: boolean }) => {
  app.setAppUserModelId(
    options.isInstalledProduct
      ? STELLA_WINDOWS_APP_USER_MODEL_ID
      : STELLA_WINDOWS_DEV_APP_USER_MODEL_ID,
  );
};
