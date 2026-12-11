// Windows: what a new install's download carried (contracts/install-carry.ts), when Windows has dropped the address
// the browser recorded on the launcher before the launcher could hand it over. stella.sh saves a carrying Windows
// download as Stella-<token>.exe; this finds that file in Downloads, asks stella.sh what the token carried, and writes
// the answer to the launcher's `download-source` as the launcher would have, so the catalog App launch and the install
// source read it like any other handoff. Done once, at a new install's first boot, and only when nothing was handed over.
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { downloadSourceUrl, downloadTokenFromFileName, parseDownloadSource } from "@stella/contracts/install-carry";
import { downloadsFolders, recentLauncherDownloads } from "./install-source.js";

const LAUNCHER_HANDOFF_FILE = "download-source";
const FETCH_TIMEOUT_MS = 5_000;
const MAX_TOKENS = 3;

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
  downloadsFolder: () => string | null;
  log?: (message: string) => void;
};

/** The stella.sh address the Windows download carried, recovered from its name; [] when there is none to recover. */
export const recoverWindowsDownloadCarry = async (options: Options): Promise<string[]> => {
  if (process.platform !== "win32" || !options.isNewInstall) return [];
  const root = process.env.STELLA_LAUNCHER_DATA_DIR?.trim() || null;
  const handoff = root ? path.join(root, LAUNCHER_HANDOFF_FILE) : null;
  if (handoff && (await readFile(handoff, "utf8").catch(() => "")).trim()) return [];
  const files = await recentLauncherDownloads(await downloadsFolders(options.downloadsFolder()));
  const tokens = [...new Set(files.map((file) => downloadTokenFromFileName(path.basename(file))).filter((token) => token !== null))];
  for (const token of tokens.slice(0, MAX_TOKENS)) {
    const url = await lookUp(token);
    if (!url) continue;
    options.log?.(`recovered what the download Stella-${token}.exe carried`);
    if (handoff) {
      try {
        await mkdir(path.dirname(handoff), { recursive: true });
        const temporary = `${handoff}.${process.pid}.tmp`;
        await writeFile(temporary, `${url}\n`);
        await rename(temporary, handoff);
      } catch (error) {
        options.log?.(`couldn't write ${handoff}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return [url];
  }
  return [];
};