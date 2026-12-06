import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { hostRunsInEngine } from "./engine-native";

const LAUNCHER_JSON = path.resolve(import.meta.dirname, "../../desktop/launcher.json");

export const pinnedBunVersion = (): string => {
  const pins = JSON.parse(readFileSync(LAUNCHER_JSON, "utf8")) as { bun?: { version?: string } };
  if (!pins.bun?.version) throw new Error(`no bun.version in ${LAUNCHER_JSON}`);
  return pins.bun.version;
};

export const launcherRoot = (): string => {
  const override = process.env.STELLA_LAUNCHER_ROOT?.trim();
  if (override) return path.resolve(override.replace(/^~(?=$|[\\/])/, os.homedir()));
  if (process.platform === "win32") return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "Stella");
  if (process.platform === "darwin") return path.join(os.homedir(), "Library", "Application Support", "Stella");
  const xdg = process.env.XDG_DATA_HOME?.trim();
  return xdg ? path.join(xdg, "stella") : path.join(os.homedir(), ".local", "share", "stella");
};

export const pinnedBunPath = (version = pinnedBunVersion()): string =>
  path.join(launcherRoot(), "runtimes", `bun-${version}`, process.platform === "win32" ? "bun.exe" : "bun");

let engineBun: string | undefined;

/**
 * The Bun binary for the tools the host starts (build children, `bun install`, tsc, view helpers). A Bun host is that
 * Bun itself; on the engine's VM it is the Bun the engine names (STELLA_BUN_PATH / STELLA_RUNE_BUN) or Stella's pinned one.
 */
export const bunExecutable = (): string => {
  if (!hostRunsInEngine()) return process.execPath;
  if (engineBun) return engineBun;
  const named = process.env.STELLA_BUN_PATH?.trim() || process.env.STELLA_RUNE_BUN?.trim();
  if (named) return (engineBun = named);
  let pinned: string | undefined;
  try {
    pinned = pinnedBunPath();
  } catch {}
  return (engineBun = pinned && existsSync(pinned) ? pinned : "bun");
};