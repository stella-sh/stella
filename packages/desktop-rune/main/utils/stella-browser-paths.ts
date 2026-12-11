import { existsSync, renameSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { STELLA_APP_DIR } from "../app-paths.js";

const workspaceStellaBrowserRoot = path.join(STELLA_APP_DIR, "packages", "stella-browser");

export const resolveStellaBrowserRoot = (): string =>
  workspaceStellaBrowserRoot;

export const currentStellaBrowserPlatformKey = (): string | null => {
  const platform = os.platform();
  const arch = os.arch();
  if (platform === "darwin" && arch === "arm64") {
    return "darwin-arm64";
  }
  if (platform === "darwin" && arch === "x64") {
    return "darwin-x64";
  }
  if (platform === "win32" && arch === "x64") {
    return "win-x64";
  }
  if (platform === "linux" && arch === "arm64") {
    return "linux-arm64";
  }
  if (platform === "linux" && arch === "x64") {
    return "linux-x64";
  }
  return null;
};

const hydratedStellaBrowserBinaryName = (): string =>
  process.platform === "win32" ? "stella-browser.exe" : "stella-browser";

export const resolveHydratedStellaBrowserBinaryPath = (
  stellaBrowserRoot = resolveStellaBrowserRoot(),
): string | null => {
  const platformKey = currentStellaBrowserPlatformKey();
  if (!platformKey) return null;
  return path.join(
    stellaBrowserRoot,
    "out",
    platformKey,
    hydratedStellaBrowserBinaryName(),
  );
};

export const resolveStellaBrowserBinaryPath = (
  stellaBrowserRoot = resolveStellaBrowserRoot(),
): string | null => {
  const hydrated = resolveHydratedStellaBrowserBinaryPath(stellaBrowserRoot);
  return hydrated && existsSync(hydrated) ? hydrated : null;
};

const promoteStagedBinary = (binaryPath: string): boolean => {
  const stagedPath = `${binaryPath}.update`;
  if (!existsSync(stagedPath)) return false;

  const previousPath = `${binaryPath}.previous`;
  try {
    rmSync(previousPath, { force: true });
    if (existsSync(binaryPath)) renameSync(binaryPath, previousPath);
    renameSync(stagedPath, binaryPath);
    rmSync(previousPath, { force: true });
    return true;
  } catch (error) {
    if (!existsSync(binaryPath) && existsSync(previousPath)) {
      try {
        renameSync(previousPath, binaryPath);
      } catch {}
    }
    throw new Error(
      `Cannot activate Stella Browser service update: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
};

export const activateStagedStellaBrowserBinary = (
  stellaBrowserRoot = resolveStellaBrowserRoot(),
): boolean => {
  const hydrated = resolveHydratedStellaBrowserBinaryPath(stellaBrowserRoot);
  return hydrated ? promoteStagedBinary(hydrated) : false;
};
