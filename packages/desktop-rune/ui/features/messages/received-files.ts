import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { SocialAttachment } from "@stella/contracts/backend/social";
import { translateNow } from "@/shared/i18n/active-translator";
import { showToast } from "../../kit";
import { fileNameParts, runsCode } from "./attachment-name";
import { messageDialogs } from "./MessageDialogs";
import { messagesOwner } from "./messages-owner";
import { onMessagesAccountChange } from "./outbox";
import { attachmentUrl } from "./social-source";

/** Where each received file was saved this session, by attachment id. */
const saved = new Map<string, string>();
const saving = new Map<string, Promise<string | null>>();

onMessagesAccountChange(() => {
  saved.clear();
  saving.clear();
});

const UNSAFE_IN_NAME = /[<>:"/\\|?*\u0000-\u001f]/gu;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)$/iu;

/** The extensions a picture of each type the server recognised may carry; anything else gets the type's own added. */
const PICTURE_EXTENSIONS: Record<string, readonly string[]> = {
  "image/png": [".png"],
  "image/jpeg": [".jpg", ".jpeg", ".jpe", ".jfif"],
  "image/gif": [".gif"],
  "image/webp": [".webp"],
};

/**
 * The file's own name with its true extension, safe on every system. A picture always ends in its picture type's
 * extension, so the system opens it as one: `cat.png.hta` holding a PNG is saved as `cat.png.hta.png`, never as an
 * HTML application.
 */
function diskName(attachment: SocialAttachment): { stem: string; ext: string } {
  const parts = fileNameParts(attachment.name);
  const picture = PICTURE_EXTENSIONS[attachment.contentType.split(";")[0]!.trim().toLowerCase()];
  const { stem, ext } = picture && !picture.includes(parts.ext) ? { stem: parts.stem + parts.ext, ext: picture[0]! } : parts;
  const safeStem = stem.replace(UNSAFE_IN_NAME, "_").slice(0, 120) || "file";
  return { stem: WINDOWS_RESERVED.test(safeStem) ? `_${safeStem}` : safeStem, ext: ext.replace(UNSAFE_IN_NAME, "_") };
}

/** The name a received file is saved and opened under: what the open-file question names and judges. */
export const receivedFileName = (attachment: SocialAttachment): { stem: string; ext: string } => diskName(attachment);

const runFile = (file: string, args: string[], options: { env?: NodeJS.ProcessEnv } = {}) =>
  new Promise<void>((resolve) => {
    execFile(file, args, { timeout: 10_000, windowsHide: true, ...(options.env ? { env: options.env } : {}) }, () => resolve());
  });

const ZONE_IDENTIFIER = "[ZoneTransfer]\r\nZoneId=3\r\nHostUrl=about:internet\r\n";

/**
 * Marks a saved file as come from the internet, as a browser marks its downloads, so the system's own checks apply when
 * it opens: SmartScreen, Office's Protected View and macro block (Windows' Zone.Identifier stream), Gatekeeper (macOS
 * quarantine). Linux has no such mark.
 */
async function markFromInternet(path: string): Promise<void> {
  if (process.platform === "win32") {
    const stream = `${path}:Zone.Identifier`;
    try {
      await writeFile(stream, ZONE_IDENTIFIER);
      if ((await readFile(stream, "utf8")).includes("ZoneId=3")) return;
    } catch {
      /* this runtime can't write the stream by name: PowerShell can */
    }
    await runFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "Set-Content -LiteralPath $env:STELLA_ZONE_FILE -Stream Zone.Identifier -Value \"[ZoneTransfer]`r`nZoneId=3`r`nHostUrl=about:internet\""], {
      env: { ...process.env, STELLA_ZONE_FILE: path },
    });
    return;
  }
  if (process.platform === "darwin") await runFile("/usr/bin/xattr", ["-w", "com.apple.quarantine", `0083;${Math.floor(Date.now() / 1000).toString(16)};Stella;`, path]);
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

/** Saves a received file to Downloads under its own name (only a known copy of this attachment is reused) and returns its path. */
async function saveReceivedFile(conversationId: string, attachment: SocialAttachment): Promise<string | null> {
  const owner = messagesOwner();
  if (!owner) return null;
  const known = saved.get(attachment.id);
  if (known && sizeAt(known) === attachment.bytes) return known;
  const dir = await downloadsDir();
  mkdirSync(dir, { recursive: true });
  const { stem, ext } = diskName(attachment);
  let path = join(dir, stem + ext);
  for (let n = 1; existsSync(path); n += 1) {
    path = join(dir, `${stem} (${n})${ext}`);
  }
  if (owner !== messagesOwner()) return null;
  const url = await attachmentUrl(conversationId, attachment.id);
  if (!url) return null;
  const response = await fetch(url);
  if (!response.ok) return null;
  const part = `${path}.part`;
  await Bun.write(part, response);
  // Marked before it takes its name: the file never sits in Downloads without the mark.
  await markFromInternet(part);
  renameSync(part, path);
  if (owner !== messagesOwner()) return null;
  saved.set(attachment.id, path);
  return path;
}

/** The received file saved in Downloads (once, however many presses ask at the same time), or null after telling the person it failed. */
async function receivedFilePath(conversationId: string, attachment: SocialAttachment): Promise<string | null> {
  const owner = messagesOwner();
  if (!owner) return null;
  let pending = saving.get(attachment.id);
  if (!pending) {
    pending = saveReceivedFile(conversationId, attachment).catch(() => null);
    saving.set(attachment.id, pending);
    void pending.finally(() => { if (saving.get(attachment.id) === pending) saving.delete(attachment.id); });
  }
  const path = await pending;
  if (owner !== messagesOwner()) return null;
  if (!path) {
    const { stem, ext } = fileNameParts(attachment.name);
    showToast({ description: translateNow("app.chat.fileLink.openFailed", { filePath: stem + ext }), variant: "error" });
  }
  return path;
}

/**
 * Opening someone's file, from a file chip or a picture tile alike: a name that can run code or carry macros asks first,
 * naming what it is and who sent it; anything else opens.
 */
export function openReceivedAttachment(conversationId: string, attachment: SocialAttachment, from: string): void {
  const { stem, ext } = diskName(attachment);
  if (!runsCode(ext)) return void openReceivedFile(conversationId, attachment);
  messageDialogs.open({ kind: "openFile", name: stem + ext, ext, from, open: () => void openReceivedFile(conversationId, attachment) });
}

/** Opens a received file the way the system opens files: saved to Downloads, then handed to its app (shown in its folder if no app takes it). */
async function openReceivedFile(conversationId: string, attachment: SocialAttachment): Promise<void> {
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
