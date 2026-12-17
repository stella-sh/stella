import { watch, type FSWatcher } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { forkDelayed } from "@stella/node-shared/shared/effect-timers.js";
import { driveFoldersNamed, describeDriveFailures, type DriveAccess } from "./drive-access.js";
import type { DriveLocalResult } from "./drive-sync.js";
import { driveShellHook } from "./drive-shell-hook.js";

/**
 * Opening a Drive file kept online only downloads it, asked for by whatever is opening it: the code tool's file
 * functions (drive-open-hook.ts, on the read that was refused) and agent shells (drive-shell-hook.ts, on the paths a
 * command is about to run with, after the shell has expanded them). Neither has to be read out of a command's text.
 *
 * They ask with a file, since a shell and a sync function can do no more: `<id>.req` holds NUL-separated
 * `open | shell`, the working folder, then paths (open) or a command's words (shell). It becomes `<id>.busy` while the
 * files come down and `<id>.ok` when done: how many came down, then what to say about any that couldn't.
 *
 * Why not the file system: only a mount (FUSE, File Provider, Cloud Files) sees every open, and Stella puts none on
 * people's computers; macOS keeps file leases for its own software.
 */
export const driveOpenFolder = (stellaDataDir: string): string => path.join(stellaDataDir, "state", "drive-sync", "open");
export const DRIVE_OPEN_DIR_ENV = "STELLA_DRIVE_OPEN_DIR";
const HOOK_FILE = "hook.sh";

/** A folder a command is run on comes down whole up to this much; past it the command says what is missing. */
const FOLDER_MAX_FILES = 500;
const FOLDER_MAX_BYTES = 2 * 1024 * 1024 * 1024;
const SCRIPT_MAX_BYTES = 512 * 1024;
const STALE_MS = 60 * 60 * 1000;
const RESCAN_MS = 2_000;
const INTERPRETER = /^(?:python[\d.]*|node|bun|deno|tsx|ruby|perl|php|osascript|bash|zsh|sh|dash|fish|pwsh|xargs|parallel)$/;

let serving: { access: DriveAccess } | null = null;

/** Whether this computer keeps some Drive files online only right now, so shells are worth hooking. */
const hooked = (): boolean => serving !== null && serving.access.drive.onlineOnlyPaths().length > 0;

/** Sourced first in an agent shell's command (bash, zsh) while there is a file to download. */
export const driveShellPrefix = (): string => {
  const dir = process.env[DRIVE_OPEN_DIR_ENV];
  if (!dir || !hooked()) return "";
  return `if [ -r "\${${DRIVE_OPEN_DIR_ENV}:-}/${HOOK_FILE}" ]; then . "$${DRIVE_OPEN_DIR_ENV}/${HOOK_FILE}"; fi; `;
};

type Wanted = { paths: Set<string>; notes: string[] };

export const serveDriveOpens = async (access: DriveAccess, requests: string): Promise<{ stop: () => Promise<void> }> => {
  await fs.rm(requests, { recursive: true, force: true });
  await fs.mkdir(requests, { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(requests, HOOK_FILE), driveShellHook(), { mode: 0o600 });
  const root = await fs.realpath(access.folder).catch(() => access.folder);
  let stopped = false;
  let watcher: FSWatcher | null = null;
  let cancelRescan = () => {};

  const relOf = async (cwd: string, given: string): Promise<string | null> => {
    const absolute = path.resolve(cwd, given);
    const full = await fs.realpath(absolute).catch(async () => path.join(await fs.realpath(path.dirname(absolute)).catch(() => path.dirname(absolute)), path.basename(absolute)));
    if (full === root) return "";
    return full.startsWith(root + path.sep) ? full.slice(root.length + 1).split(path.sep).join("/") : null;
  };

  const addFolder = async (rel: string, online: readonly string[], wanted: Wanted): Promise<void> => {
    const inside = rel === "" ? [...online] : online.filter((file) => file.startsWith(`${rel}/`));
    if (inside.length === 0) return;
    let bytes = 0;
    if (inside.length <= FOLDER_MAX_FILES) {
      for (const file of inside) bytes += (await fs.lstat(path.join(root, ...file.split("/"))).catch(() => null))?.size ?? 0;
      if (bytes <= FOLDER_MAX_BYTES) return void inside.forEach((file) => wanted.paths.add(file));
    }
    wanted.notes.push(
      `Stella Drive: ${inside.length} files under ${rel || "the Drive"} are kept online only here, too many to download for a whole-folder command; name the files or a smaller folder to have them downloaded.`,
    );
  };

  /** The files a command's own text or script names: a script that builds its paths gets the folders it names. */
  const addText = async (text: string, cwd: string, online: readonly string[], wanted: Wanted): Promise<void> => {
    const named = driveFoldersNamed(text, access.folder, online, cwd);
    for (const file of named.files) wanted.paths.add(file);
    for (const dir of named.folders) await addFolder(dir, online, wanted);
  };

  const wantedBy = async (kind: string, cwd: string, args: string[]): Promise<Wanted> => {
    const wanted: Wanted = { paths: new Set(), notes: [] };
    const online = access.drive.onlineOnlyPaths();
    if (online.length === 0) return wanted;
    const known = new Set(online);
    const interpreter = kind === "shell" && INTERPRETER.test(path.basename(args[0] ?? ""));
    for (const [index, arg] of args.entries()) {
      if (!arg) continue;
      // --out=<path>, file=@<path>, host:<path>
      const forms = kind === "open" ? [arg] : [...new Set([arg, arg.slice(arg.indexOf("=") + 1), arg.slice(arg.indexOf("@") + 1), arg.slice(arg.lastIndexOf(":") + 1)])];
      for (const form of forms) {
        if (!form || form.length > 4_096) continue;
        const rel = await relOf(cwd, form);
        if (rel === null) continue;
        if (known.has(rel)) wanted.paths.add(rel);
        else if (form !== "." || index > 0) {
          if ((await fs.stat(path.resolve(cwd, form)).catch(() => null))?.isDirectory()) await addFolder(rel, online, wanted);
        }
      }
      if (kind !== "shell" || index > 8) continue;
      if (interpreter && /[\s"'/]/.test(arg) && arg.length > 8) await addText(arg, cwd, online, wanted);
      const stat = await fs.stat(path.resolve(cwd, arg)).catch(() => null);
      if (stat?.isFile() && stat.size <= SCRIPT_MAX_BYTES && (index === 0 || interpreter)) {
        const text = await fs.readFile(path.resolve(cwd, arg), "utf8").catch(() => "");
        if (!text.includes("\0")) await addText(text, cwd, online, wanted);
      }
    }
    return wanted;
  };

  const answer = async (name: string): Promise<void> => {
    const base = path.join(requests, name.slice(0, -".req".length));
    const taken = await fs.rename(`${base}.req`, `${base}.busy`).then(() => true, () => false);
    if (!taken) return;
    let count = 0;
    let notes: string[] = [];
    try {
      const [kind = "", cwd = "/", ...args] = (await fs.readFile(`${base}.busy`, "utf8")).split("\0");
      const wanted = await wantedBy(kind, cwd, args);
      notes = wanted.notes;
      if (wanted.paths.size > 0) {
        const results = await access.drive.ensureLocal([...wanted.paths]);
        count = results.filter((result) => result.state === "downloaded").length;
        const failures = results.filter((result): result is Extract<DriveLocalResult, { state: "failed" }> => result.state === "failed");
        if (failures.length > 0) notes = [...notes, describeDriveFailures(failures)];
      }
    } catch (error) {
      console.warn("[drive-open] a request failed:", error instanceof Error ? error.message : String(error));
    }
    await fs.writeFile(`${base}.tmp`, `${count}\n${notes.join("\n")}\n`, { mode: 0o600 });
    await fs.rename(`${base}.tmp`, `${base}.ok`);
    await fs.rm(`${base}.busy`, { force: true });
  };

  const scan = async (): Promise<void> => {
    const names = await fs.readdir(requests).catch(() => [] as string[]);
    for (const name of names) {
      if (name.endsWith(".req")) void answer(name).catch(() => undefined);
      else if (name !== HOOK_FILE) {
        // An answer nobody came back for (its command was stopped).
        const stat = await fs.stat(path.join(requests, name)).catch(() => null);
        if (stat && !name.endsWith(".busy") && Date.now() - stat.mtimeMs > STALE_MS) await fs.rm(path.join(requests, name), { force: true });
      }
    }
  };
  // The watch answers at once; the slow look covers a change it missed.
  const rescan = () => {
    cancelRescan = forkDelayed(RESCAN_MS, () => {
      if (stopped) return;
      void scan().finally(rescan);
    });
  };
  try {
    watcher = watch(requests, () => void scan());
    watcher.on("error", () => undefined);
  } catch {}
  rescan();
  const mine = { access };
  serving = mine;
  return {
    stop: async () => {
      stopped = true;
      if (serving === mine) serving = null;
      cancelRescan();
      watcher?.close();
      await fs.rm(requests, { recursive: true, force: true }).catch(() => undefined);
    },
  };
};
