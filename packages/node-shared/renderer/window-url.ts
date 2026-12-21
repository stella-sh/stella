import { isLowMemoryWindowsDevice } from "../shared/resource-profile.js";
import { RENDERER_ORIGIN } from "./origin.js";

export type WindowLoadMode = "full" | "overlay" | "companion" | "companion-panel" | "live";

const getWindowEntryFile = (windowMode: WindowLoadMode) => {
  switch (windowMode) {
    case "overlay":
    case "live":
      return "overlay.html";
    case "companion":
    case "companion-panel":
      return "companion.html";
    case "full":
    default:
      return "index.html";
  }
};

export const getSourceUrl = (windowMode: WindowLoadMode) => {
  const url = new URL(getWindowEntryFile(windowMode), `${RENDERER_ORIGIN}/`);
  url.searchParams.set("window", windowMode);
  if (isLowMemoryWindowsDevice()) {
    url.searchParams.set("lowPower", "1");
  }
  return url.toString();
};
