import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { SocialAttachment } from "@stella/contracts/backend/social";
import { translateNow } from "@/shared/i18n/active-translator";
import { showToast } from "../../kit";
import { fileNameParts } from "./attachment-name";
import { attachmentUrl } from "./social-source";

/** Where each received file was saved this session, by attachment id. */
const saved = new Map<string, string>();
const saving = new Map<string, Promise<string | null>>();

const UNSAFE_IN_NAME = /[<>:"/\\|?*\u0000-\u001f]/gu;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)$/iu;

/** The file's own name with its true extension, safe on every system. */
function diskName(attachment: SocialAttachment): { stem: string; ext: string } {
  const { stem, ext } = fileNameParts(attachment.name);
  const safeStem = stem.replace(UNSAFE_IN_NAME, "_").slice(0, 120) || "file";
  return { stem: WINDOWS_RESERVED.test(safeStem) ? `_${safeStem}` : safeStem, ext: ext.replace(UNSAFE_IN_NAME, "_") };
}

const sizeAt = (path: string): number | null => {
  try {
    return statSync(path).size;
  } catch {
    return null;
  }
};

/** The person's Downloads folder, including one they moved: Windows keeps it in the registry, Linux in user-dirs.dirs. */
let downloads: Promise<string> | null = null;
function downloadsDir(): Promise<string> {
  const fallback = join(homedir(), "Downloads");
  downloads ??= new Promise<string>((resolve) => {
    if (process.platform === "win32") {
      execFile("reg", ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders", "/v", "{374DE290-123F-4565-9164-39C4925E467B}"], { timeout: 3000, windowsHide: true, encoding: "utf8" }, (error, out) => {
        const value = error ? undefined : out.match(/REG_(?:EXPAND_)?SZ\s+(.+)\s*$/mu)?.[1]?.trim();
        resolve(value ? value.replace(/%([^%]+)%/gu, (whole, name: string) => process.env[name] ?? whole) : fallback);
      });
      return;
    }
    if (process.platform === "linux") {
      try {
        const config = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
        const line = readFileSync(join(config, "user-dirs.dirs"), "utf8").match(/^XDG_DOWNLOAD_DIR="([^"]+)"/mu)?.[1];
        const dir = line?.replace(/^\$HOME/u, homedir());
        if (dir && dir !== homedir()) return resolve(dir);
      } catch {
        /* no user-dirs.dirs: the usual folder */
      }
    }
    resolve(fallback);
  });
  return downloads;
}

/** Saves a received file to Downloads under its own name (an already-saved copy of the same size is reused) and returns its path. */
async function saveReceivedFile(conversationId: string, attachment: SocialAttachment): Promise<string | null> {
  const known = saved.get(attachment.id);
  if (known && sizeAt(known) === attachment.bytes) return known;
  const dir = await downloadsDir();
  mkdirSync(dir, { recursive: true });
  const { stem, ext } = diskName(attachment);
  let path = join(dir, stem + ext);
  for (let n = 1; existsSync(path); n += 1) {
    if (sizeAt(path) === attachment.bytes) {
      saved.set(attachment.id, path);
      return path;
    }
    path = join(dir, `${stem} (${n})${ext}`);
  }
  const url = await attachmentUrl(conversationId, attachment.id);
  if (!url) return null;
  const response = await fetch(url);
  if (!response.ok) return null;
  const part = `${path}.part`;
  await Bun.write(part, response);
  renameSync(part, path);
  saved.set(attachment.id, path);
  return path;
}

/** The received file saved in Downloads (once, however many presses ask at the same time), or null after telling the person it failed. */
async function receivedFilePath(conversationId: string, attachment: SocialAttachment): Promise<string | null> {
  let pending = saving.get(attachment.id);
  if (!pending) {
    pending = saveReceivedFile(conversationId, attachment).catch(() => null);
    saving.set(attachment.id, pending);
    void pending.finally(() => saving.delete(attachment.id));
  }
  const path = await pending;
  if (!path) {
    const { stem, ext } = fileNameParts(attachment.name);
    showToast({ description: translateNow("app.chat.fileLink.openFailed", { filePath: stem + ext }), variant: "error" });
  }
  return path;
}

/** Opens a received file the way the system opens files: saved to Downloads, then handed to its app (shown in its folder if no app takes it). */
export async function openReceivedFile(conversationId: string, attachment: SocialAttachment): Promise<void> {
  const path = await receivedFilePath(conversationId, attachment);
  if (!path) return;
  const system = window.desktop?.system;
  const opened = await system?.openPath?.(path).catch(() => null);
  if (!opened?.ok) system?.showItemInFolder?.(path);
}

/** Saves a received file to Downloads and shows it selected in its folder (Explorer, Finder or the file manager). */
export async function showReceivedFileInFolder(conversationId: string, attachment: SocialAttachment): Promise<void> {
  const path = await receivedFilePath(conversationId, attachment);
  if (path) window.desktop?.system?.showItemInFolder?.(path);
}
