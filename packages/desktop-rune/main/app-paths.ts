import path from "node:path";

export const STELLA_APP_DIR = path.resolve(import.meta.dirname, "..", "..", "..");
export const DESKTOP_DIR = path.join(STELLA_APP_DIR, "packages", "desktop");
export const PUBLIC_DIR = path.join(STELLA_APP_DIR, "packages", "desktop-rune", "public");
export const RESOURCES_DIR = path.join(DESKTOP_DIR, "resources");
export const NATIVE_OUT_DIR = path.join(STELLA_APP_DIR, "packages", "native", "out");
