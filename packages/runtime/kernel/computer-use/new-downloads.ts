import { execFile } from "node:child_process";
import { readdir, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/** Files that can start something or carry it: programs, installers, disk images, archives, scripts, Office files with macros. */
const CAN_START =
  /\.(?:exe|msi|msix|appx|com|scr|cpl|bat|cmd|ps1|vbs|vbe|js|jse|wsf|hta|lnk|url|reg|jar|dll|app|dmg|pkg|mpkg|command|sh|zsh|bash|tool|terminal|workflow|scpt|applescript|py|pyw|zip|7z|rar|tar|gz|tgz|bz2|xz|cab|iso|img|vhdx?|docm|dotm|xlsm|xltm|xlam|xll|pptm|potm|ppsm|ppam|iqy)$/i;

const markMac = (file: string): Promise<void> =>
  new Promise((resolve) => {
    execFile("/usr/bin/xattr", ["-p", "com.apple.quarantine", file], { timeout: 2_000 }, (missing) => {
      if (!missing) return resolve();
      const mark = `0081;${Math.floor(Date.now() / 1000).toString(16)};Stella;`;
      execFile("/usr/bin/xattr", ["-w", "com.apple.quarantine", mark, file], { timeout: 2_000 }, () => resolve());
    });
  });

/** "wx": a file that already has the mark keeps it. */
const markWindows = (file: string): Promise<void> =>
  writeFile(`${file}:Zone.Identifier`, "[ZoneTransfer]\r\nZoneId=3\r\n", { flag: "wx" });

/**
 * Gives new files in the person's Downloads folder the system's "from the internet" mark, as a browser would. Linux has
 * no such mark. The folder is only opened if something in it changed, because macOS asks the person before it opens.
 */
export const markNewDownloads = async (since: number): Promise<void> => {
  const mark = process.platform === "darwin" ? markMac : process.platform === "win32" ? markWindows : undefined;
  if (!mark) return;
  const folder = path.join(os.homedir(), "Downloads");
  if (((await stat(folder).catch(() => undefined))?.mtimeMs ?? 0) < since) return;
  const names = (await readdir(folder).catch(() => [])).filter((name) => CAN_START.test(name));
  await Promise.allSettled(
    names.map(async (name) => {
      const file = path.join(folder, name);
      if ((await stat(file)).birthtimeMs >= since) await mark(file);
    }),
  );
};