// Windows: what a new install's download carried (contracts/install-carry.ts), when Windows has dropped the address
// the browser recorded on the launcher before the launcher could hand it over. stella.sh saves a carrying Windows
// download as Stella-<token>.exe; this finds that file in Downloads, asks stella.sh what the token carried, and writes
// the answer to the launcher's `download-source` as the launcher would have, so the catalog App launch and the install
// source read it like any other handoff. Done at a new install's first boot, only when nothing was handed over; when
// stella.sh couldn't be reached then (offline, a timeout, an error), a marker keeps it pending and later boots try again
// (for up to 14 days, as long as the file is in Downloads), and the install source doesn't count the install as looked at.
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { downloadSourceUrl, downloadTokenFromFileName, parseDownloadSource } from "@stella/contracts/install-carry";
import { downloadsFolders, recentLauncherDownloads } from "./install-source.js";

const LAUNCHER_HANDOFF_FILE = "download-source";
const FETCH_TIMEOUT_MS = 5_000;
const MAX_TOKENS = 3;
const PENDING_FILE = "download-carry-pending.json";
const PENDING_MS = 14 * 24 * 60 * 60_000;

const siteOrigin = (): string => {
  const raw = (process.env.STELLA_WEB_URL ?? process.env.VITE_STELLA_WEB_URL ?? "").trim();
  try {
    return raw ? new URL(raw).origin : "https://stella.sh";
  } catch {
    return "https://stella.sh";
  }
};

/** The carry's address; "missing" when stella.sh answered that it has none; "failed" when it couldn't be asked. */
const lookUp = async (token: string): Promise<string | "missing" | "failed"> => {
  try {
    const response = await fetch(downloadSourceUrl(token, siteOrigin()), {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (response.status === 404) return "missing";
    if (!response.ok) return "failed";
    return (await parseDownloadSource(token, await response.json())) ?? "missing";
  } catch {
    return "failed";
  }
};

type Options = {
  isNewInstall: boolean;
  stellaDataDirPath: string;
  downloadsFolder: () => string | null;
  log?: (message: string) => void;
};

export type RecoveredDownload = {
  /** The stella.sh address the download carried, recovered from its name; [] when there is none. */
  urls: string[];
  /** A carrying download was found but stella.sh couldn't be asked: a later boot tries again. */
  pending: boolean;
};

const NOTHING: RecoveredDownload = { urls: [], pending: false };

const pendingSince = async (file: string): Promise<number | null> => {
  try {
    const at = (JSON.parse(await readFile(file, "utf8")) as { atMs?: unknown }).atMs;
    return typeof at === "number" && Date.now() - at < PENDING_MS ? at : null;
  } catch {
    return null;
  }
};

/** What the Windows download carried, recovered from its name (see above). */
export const recoverWindowsDownloadCarry = async (options: Options): Promise<RecoveredDownload> => {
  if (process.platform !== "win32") return NOTHING;
  const pendingFile = path.join(options.stellaDataDirPath, "state", PENDING_FILE);
  const since = await pendingSince(pendingFile);
  if (!options.isNewInstall && since === null) return NOTHING;
  const settle = async (result: RecoveredDownload): Promise<RecoveredDownload> => {
    try {
      if (result.pending) {
        await mkdir(path.dirname(pendingFile), { recursive: true });
        await writeFile(pendingFile, JSON.stringify({ atMs: since ?? Date.now() }));
      } else if (since !== null) {
        await rm(pendingFile, { force: true });
      }
    } catch {}
    return result;
  };
  const root = process.env.STELLA_LAUNCHER_DATA_DIR?.trim() || null;
  const handoff = root ? path.join(root, LAUNCHER_HANDOFF_FILE) : null;
  if (handoff && (await readFile(handoff, "utf8").catch(() => "")).trim()) return settle(NOTHING);
  const files = await recentLauncherDownloads(await downloadsFolders(options.downloadsFolder()));
  const tokens = [...new Set(files.map((file) => downloadTokenFromFileName(path.basename(file))).filter((token) => token !== null))];
  let failed = false;
  for (const token of tokens.slice(0, MAX_TOKENS)) {
    const url = await lookUp(token);
    if (url === "failed") failed = true;
    if (url === "failed" || url === "missing") continue;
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
    return settle({ urls: [url], pending: false });
  }
  if (failed) options.log?.("couldn't ask stella.sh what the download carried; trying again next launch");
  return settle({ urls: [], pending: failed });
};
