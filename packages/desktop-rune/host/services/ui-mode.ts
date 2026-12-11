import path from "node:path";
import { isPrebuiltReleaseDir } from "../../../node-shared/shared/prebuilt-release";

export const uiBuildMode = (): "production" | "development" => {
  const forced = process.env.STELLA_RUNE_UI_MODE;
  if (forced === "production" || forced === "development") return forced;
  // A release slot carries production builds only, and nothing can rebuild it in another mode.
  if (process.env.STELLA_LAUNCHER === "1" || isPrebuiltReleaseDir(path.resolve(import.meta.dir, "../../../.."))) return "production";
  return "development";
};

const REACT_MODULES = ["react", "react/jsx-runtime", "react/jsx-dev-runtime", "react-reconciler", "react-reconciler/constants", "scheduler"];

export function pinReactBuild() {
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = uiBuildMode();
  try {
    for (const name of REACT_MODULES) require(name);
  } finally {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
  }
}
