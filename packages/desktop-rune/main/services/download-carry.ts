import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { DOWNLOAD_TOKEN_PATTERN, downloadSourceUrl, downloadTokenFromFileName, installCarryQuery, parseDownloadSource } from "@stella/contracts/install-carry";
import { downloadsFolders, launcherHandoffUrls, recentLauncherDownloads } from "./install-source.js";

const FETCH_TIMEOUT_MS = 4_000;
const PENDING_MS = 14 * 24 * 60 * 60_000;

const siteOrigin = (): string => {
  const raw = (process.env.STELLA_WEB_URL ?? process.env.VITE_STELLA_WEB_URL ?? "").trim();
  try {
    return raw ? new URL(raw).origin : "https://stella.sh";
  } catch {
    return "https://stella.sh";
  }
};

const lookUp = async (token: string): Promise<string | null> => {
  try {
    const response = await fetch(downloadSourceUrl(token, siteOrigin()), {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    return response.ok ? await parseDownloadSource(token, await response.json()) : null;
  } catch {
    return null;
  }
};

type Options = {
  isNewInstall: boolean;
  stellaDataDirPath: string;
  downloadsFolder: () => string | null;
  log?: (message: string) => void;
};

export type RecoveredDownload = { urls: string[]; pending: boolean; finish?: () => Promise<void> };
const NOTHING: RecoveredDownload = { urls: [], pending: false };

const pendingDownload = async (file: string): Promise<string | null> => {
  try {
    const { token, atMs } = JSON.parse(await readFile(file, "utf8"));
    if (typeof atMs === "number" && Date.now() - atMs < PENDING_MS && typeof token === "string" && DOWNLOAD_TOKEN_PATTERN.test(token)) return token;
  } catch {}
  return null;
};

const hasCarry = (address: string): boolean => {
  try {
    const url = new URL(address);
    const isDownload = url.hostname === "dl.stella.sh" || (["stella.sh", "www.stella.sh"].includes(url.hostname) && /^\/download\/(?:windows|win)$/.test(url.pathname));
    return isDownload && installCarryQuery(url.searchParams) !== null;
  } catch {
    return false;
  }
};

const runningToken = (urls: string[]): string | null => {
  const prefix = downloadSourceUrl("");
  for (const url of urls) {
    const token = url.slice(prefix.length);
    if (url.startsWith(prefix) && DOWNLOAD_TOKEN_PATTERN.test(token)) return token;
  }
  return null;
};

/** Zone.Identifier may be stripped on open. Prefer the running launcher's name to guesses from other downloads. */
export const recoverWindowsDownloadCarry = async (options: Options): Promise<RecoveredDownload> => {
  const marker = path.join(options.stellaDataDirPath, "state", "download-carry-pending.json");
  const pending = await pendingDownload(marker);
  if (!options.isNewInstall && !pending) return NOTHING;
  const handoff = await launcherHandoffUrls();
  let token = pending ?? runningToken(handoff);
  if (!token && (process.platform !== "win32" || handoff.some(hasCarry))) return NOTHING;
  if (!token) {
    // A launcher without filename handoff can leave just a bare referrer. Don't revive an older unrelated request.
    const [file] = await recentLauncherDownloads(await downloadsFolders(options.downloadsFolder()));
    token = file ? downloadTokenFromFileName(path.basename(file)) : null;
  }
  if (!token) return NOTHING;
  if (!pending) {
    await mkdir(path.dirname(marker), { recursive: true }).catch(() => {});
    await writeFile(marker, JSON.stringify({ token, atMs: Date.now() }), { mode: 0o600 }).catch(() => {});
  }
  let url: string | null = null;
  for (const address of handoff) {
    if (hasCarry(address)) {
      url = await parseDownloadSource(token, { url: address });
      if (url) break;
    }
  }
  url ??= await lookUp(token);
  if (!url) {
    // A newly stored download can take time to reach another region.
    await delay(1_500);
    url = await lookUp(token);
  }
  if (!url) {
    options.log?.("download source unavailable; retrying this download on next launch");
    return { urls: [], pending: true };
  }
  const root = process.env.STELLA_LAUNCHER_DATA_DIR?.trim();
  if (root) {
    const file = path.join(root, "download-source");
    const temporary = `${file}.${process.pid}.tmp`;
    try {
      await mkdir(root, { recursive: true });
      await writeFile(temporary, `${url}\n`, { mode: 0o600 });
      await rename(temporary, file);
    } catch {
      await rm(temporary, { force: true }).catch(() => {});
    }
  }
  return { urls: [url], pending: false, finish: () => rm(marker, { force: true }).catch(() => {}) };
};
