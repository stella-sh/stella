import path from "node:path";
import { resolveSourceAppDir } from "../../node-shared/shared/prebuilt-release.js";

/** The app folder Stella runs from: a release slot (`<root>/releases/<commit>`) or a source checkout. Its assets, boot bundles and helpers load from here. */
export const RUNNING_APP_DIR = path.resolve(import.meta.dirname, "..", "..", "..");
/** The editable source checkout behind it (drafts and `modify-stella` work here): the same folder unless it is a release slot. */
export const SOURCE_APP_DIR = resolveSourceAppDir(RUNNING_APP_DIR);
export const STELLA_APP_DIR = RUNNING_APP_DIR;
export const DESKTOP_DIR = path.join(STELLA_APP_DIR, "packages", "desktop");
export const PUBLIC_DIR = path.join(STELLA_APP_DIR, "packages", "desktop-rune", "public");
export const RESOURCES_DIR = path.join(DESKTOP_DIR, "resources");
export const NATIVE_OUT_DIR = path.join(STELLA_APP_DIR, "packages", "native", "out");