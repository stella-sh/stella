import { app } from "../host/platform/index.ts";
import {
  STELLA_WINDOWS_APP_USER_MODEL_ID,
  STELLA_WINDOWS_DEV_APP_USER_MODEL_ID,
} from "./bootstrap/constants.js";

/** Before the first window and the first notification. */
export const applyWindowsIdentity = (options: { isInstalledProduct: boolean }) => {
  // A test copy with the product's ID shares its taskbar button and its
  // notifications.
  app.setAppUserModelId(
    options.isInstalledProduct
      ? STELLA_WINDOWS_APP_USER_MODEL_ID
      : STELLA_WINDOWS_DEV_APP_USER_MODEL_ID,
  );
};
