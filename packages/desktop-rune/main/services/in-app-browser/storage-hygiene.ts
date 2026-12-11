import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import type { Session, StorageType } from "../../../host/platform/index.ts";

const isLoopbackHost = (host: string) =>
  host === "localhost" ||
  host.endsWith(".localhost") ||
  host === "[::1]" ||
  /^127(?:\.\d{1,3}){3}$/.test(host);

const indexedDbFolderOrigin = (name: string): string | null => {
  const match = /^(https?)_(.+)_(\d+)\.indexeddb\.(?:leveldb|blob)$/.exec(name);
  if (!match) return null;
  const [, scheme, host, port] = match;
  const defaultPort = scheme === "https" ? "443" : "80";
  return `${scheme}://${host}${port === "0" || port === defaultPort ? "" : `:${port}`}`;
};

const isLoopbackOrigin = (origin: string) => {
  try {
    return isLoopbackHost(new URL(origin).hostname);
  } catch {
    return false;
  }
};

const LOOPBACK_ORIGIN_LIMIT_BYTES = 256 * 1024 * 1024;

const SITE_STORAGES: StorageType[] = [
  "indexdb",
  "localstorage",
  "cachestorage",
  "serviceworkers",
  "filesystem",
];

const pathSize = async (target: string): Promise<number> => {
  let info;
  try {
    info = await lstat(target);
  } catch {
    return 0;
  }
  if (info.isSymbolicLink()) return 0;
  if (!info.isDirectory()) return info.size;
  let names: string[];
  try {
    names = await readdir(target);
  } catch {
    return 0;
  }
  let total = 0;
  for (const name of names) total += await pathSize(path.join(target, name));
  return total;
};

const clearOversizedLoopbackOrigins = async (browserSession: Session) => {
  const profileDir = browserSession.chromiumProfileDir;
  if (!profileDir) return;
  const indexedDbRoot = path.join(profileDir, "Default", "IndexedDB");
  let names: string[];
  try {
    names = await readdir(indexedDbRoot);
  } catch {
    return;
  }
  const sizes = new Map<string, number>();
  for (const name of names) {
    const origin = indexedDbFolderOrigin(name);
    if (!origin || !isLoopbackOrigin(origin)) continue;
    const size = await pathSize(path.join(indexedDbRoot, name));
    sizes.set(origin, (sizes.get(origin) ?? 0) + size);
  }
  for (const [origin, size] of sizes) {
    if (size <= LOOPBACK_ORIGIN_LIMIT_BYTES) continue;
    await browserSession.clearStorageData({ origin, storages: SITE_STORAGES });
    console.warn(
      `[in-app-browser] Cleared ${Math.round(size / 1024 / 1024)} MB of storage for ${origin}.`,
    );
  }
};

/** Local dev servers can leave hundreds of MB in the browser profile; clear any loopback origin past the limit. */
export const trimInAppBrowserStorage = async (browserSession: Session) => {
  await clearOversizedLoopbackOrigins(browserSession).catch((error: unknown) => {
    console.warn(
      `[in-app-browser] Loopback storage trim failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  });
};
