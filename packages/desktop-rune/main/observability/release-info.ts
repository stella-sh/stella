import { readFileSync } from "node:fs";
import { open } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { app } from "../../host/platform/index.ts";
import { gitRaw } from "@stella/node-shared/app-source/git.js";
import { appHydrationInProgress } from "@stella/node-shared/integrations/app-hydration.js";
import { isPrebuiltReleaseDir, readPrebuiltRelease } from "@stella/node-shared/shared/prebuilt-release";

const RELEASE_LABEL = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,31}$/;
const UPSTREAM_REF = "refs/remotes/stella-upstream/main";
const LAUNCHER_LOG_TAIL_BYTES = 1024 * 1024;

const shortCommit = (commit?: string) => commit && /^[0-9a-f]{40,64}$/.test(commit) ? commit.slice(0, 12) : null;

const publishedSource = async (appDir: string | null | undefined): Promise<string | null> => {
  if (!appDir) return null;
  if (isPrebuiltReleaseDir(appDir)) return shortCommit(readPrebuiltRelease(appDir)?.commit);
  if (appHydrationInProgress()) return null;
  const result = await gitRaw(appDir, ["merge-base", "HEAD", UPSTREAM_REF], {
    background: true,
    timeoutMs: 10_000,
  }).catch(() => null);
  return result?.code === 0 ? shortCommit(result.stdout.trim()) : null;
};

let cachedLauncherVersion: { root: string; promise: Promise<string | null> } | null = null;
let cachedOsLabel: string | null = null;

const readLauncherVersion = async (root: string): Promise<string | null> => {
  const file = await open(path.join(root, "logs", "launcher.log"), "r").catch(() => null);
  if (!file) return null;
  try {
    const { size } = await file.stat();
    const length = Math.min(size, LAUNCHER_LOG_TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    await file.read(buffer, 0, length, size - length);
    const starts = [...buffer.toString("utf8").matchAll(/launcher: start .*?\bversion=(\d{1,9})\b/g)];
    return starts.at(-1)?.[1] ?? null;
  } catch {
    return null;
  } finally {
    await file.close().catch(() => {});
  }
};

const launcherVersion = (): Promise<string | null> => {
  const fromEnv = process.env.STELLA_LAUNCHER_VERSION?.trim();
  if (fromEnv && /^\d{1,9}$/.test(fromEnv)) return Promise.resolve(fromEnv);
  const root = process.env.STELLA_LAUNCHER_DATA_DIR?.trim();
  if (!root) return Promise.resolve(null);
  if (!cachedLauncherVersion || cachedLauncherVersion.root !== root) {
    const promise = readLauncherVersion(root).then((v) => {
      if (v === null && cachedLauncherVersion?.promise === promise) cachedLauncherVersion = null;
      return v;
    });
    cachedLauncherVersion = { root, promise };
  }
  return cachedLauncherVersion.promise;
};

export const releaseLabel = async (appDir: string | null | undefined): Promise<string> => {
  const version = app.getVersion();
  const base = RELEASE_LABEL.test(version) && !version.includes("+") ? version : "unknown";
  const [source, launcher] = await Promise.all([publishedSource(appDir), launcherVersion()]);
  const build = [source && `s${source}`, launcher && `l${launcher}`].filter(Boolean);
  const label = build.length ? `${base}+${build.join(".")}` : base;
  return RELEASE_LABEL.test(label) ? label : base;
};

const OS_NAMES: Partial<Record<NodeJS.Platform, string>> = {
  darwin: "macOS",
  win32: "Windows",
  linux: "Linux",
};

/** The macOS product version, else the kernel release (Windows' is its build, 10.0.N). */
const systemVersion = (): string => {
  if (process.platform === "darwin") {
    try {
      const plist = readFileSync("/System/Library/CoreServices/SystemVersion.plist", "utf8");
      const version = plist.match(/<key>ProductVersion<\/key>\s*<string>([^<]+)<\/string>/)?.[1];
      if (version) return version;
    } catch {}
  }
  return os.release();
};

export const osLabel = (): string => {
  if (cachedOsLabel !== null) return cachedOsLabel;
  const name = OS_NAMES[process.platform] ?? process.platform;
  const version = systemVersion();
  cachedOsLabel = `${name} ${version} (${process.arch})`;
  return cachedOsLabel;
};
