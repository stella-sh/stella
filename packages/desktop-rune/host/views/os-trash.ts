import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, join } from "node:path";
import { t } from "../../main/services/i18n-service.js";

let gio: boolean | null = null;
const hasGio = () => (gio ??= spawnSync("sh", ["-c", "command -v gio"], { stdio: "ignore" }).status === 0);

const freeName = (dir: string, name: string): string => {
  if (!existsSync(join(dir, name))) return name;
  const ext = extname(name);
  const stem = ext ? name.slice(0, -ext.length) : name;
  for (let i = 2; ; i++) {
    const next = `${stem} ${i}${ext}`;
    if (!existsSync(join(dir, next)) && !existsSync(join(dir, "..", "info", `${next}.trashinfo`))) return next;
  }
};

const two = (n: number) => String(n).padStart(2, "0");

function linuxHomeTrash(path: string): void {
  const root = join(process.env.XDG_DATA_HOME?.trim() || join(homedir(), ".local", "share"), "Trash");
  const files = join(root, "files");
  const info = join(root, "info");
  mkdirSync(files, { recursive: true, mode: 0o700 });
  mkdirSync(info, { recursive: true, mode: 0o700 });
  const name = freeName(files, basename(path));
  const at = new Date();
  const date = `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}T${two(at.getHours())}:${two(at.getMinutes())}:${two(at.getSeconds())}`;
  const infoFile = join(info, `${name}.trashinfo`);
  writeFileSync(infoFile, `[Trash Info]\nPath=${encodeURI(path).replace(/[?#]/gu, encodeURIComponent)}\nDeletionDate=${date}\n`, { flag: "wx" });
  try {
    renameSync(path, join(files, name));
  } catch (error) {
    rmSync(infoFile, { force: true });
    throw error;
  }
}

export function moveToTrash(path: string): void {
  if (process.platform === "linux") {
    if (hasGio()) {
      const result = spawnSync("gio", ["trash", "--", path], { encoding: "utf8", timeout: 30_000 });
      if (result.status === 0) return;
    }
    try {
      linuxHomeTrash(path);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      throw new Error(code === "EXDEV" ? t("desktop.views.trash.otherDisk", { name: basename(path) }) : t("desktop.views.trash.failed", { name: basename(path), error: code ?? (error as Error).message }));
    }
  }
  if (process.platform === "darwin") {
    const trash = join(homedir(), ".Trash");
    try {
      renameSync(path, join(trash, freeName(trash, basename(path))));
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      throw new Error(code === "EXDEV" ? t("desktop.views.trash.otherDisk", { name: basename(path) }) : t("desktop.views.trash.failed", { name: basename(path), error: code ?? (error as Error).message }));
    }
  }
  if (process.platform === "win32") {
    // The path goes in through the environment, never into the script's text.
    const script =
      "$ErrorActionPreference='Stop'; Add-Type -AssemblyName Microsoft.VisualBasic; $p=$env:STELLA_TRASH_PATH; " +
      "if (Test-Path -LiteralPath $p -PathType Container) { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($p,'OnlyErrorDialogs','SendToRecycleBin') } " +
      "else { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p,'OnlyErrorDialogs','SendToRecycleBin') }";
    const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { env: { ...process.env, STELLA_TRASH_PATH: path }, encoding: "utf8", timeout: 60_000, windowsHide: true });
    if (result.status === 0) return;
    throw new Error(result.stderr ? t("desktop.views.trash.recycleBinFailedDetail", { name: basename(path), error: result.stderr.trim().split("\n")[0] ?? "" }) : t("desktop.views.trash.recycleBinFailed", { name: basename(path) }));
  }
  throw new Error(t("desktop.views.trash.none"));
}
