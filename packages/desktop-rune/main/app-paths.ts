// The app folder main runs from (the Stella source an install runs) and the places in it main
// reads. In the host bundle `import.meta.dirname` is an expression on the app folder the bundle
// runs from (scripts/lib/module-paths.mjs), so these hold there too.

import path from "node:path";

/** The Stella source folder: the repository root. */
export const STELLA_APP_DIR = path.resolve(import.meta.dirname, "..", "..", "..");
/** The launcher's contract folder: launcher.json, build/ (icons), resources/, scripts/. */
export const DESKTOP_DIR = path.join(STELLA_APP_DIR, "packages", "desktop");
/** The UI's static files (icons, sounds, the boot script). */
export const PUBLIC_DIR = path.join(STELLA_APP_DIR, "packages", "desktop-rune", "public");
/** Bundled resources: sounds and on-device models. */
export const RESOURCES_DIR = path.join(DESKTOP_DIR, "resources");
/** Native helpers (packages/native/out/<platform>, built or downloaded by download-native-helpers.mjs). */
export const NATIVE_OUT_DIR = path.join(STELLA_APP_DIR, "packages", "native", "out");
