import path from "node:path";
import { forkDelayed } from "@stella/node-shared/shared/effect-timers.js";

import type { DriveOnDemand, DriveLocalResult } from "./drive-sync.js";

/**
 * Drive files kept online only, as tools meet them. A computer keeps only some of its Drive's bytes (see drive-sync's
 * on-demand files); the rest stand in the folder as placeholders nothing can read. Any tool call that names one of
 * those files (a shell command, a code cell, a file tool's path, a stella://drive link) downloads it first, and a call
 * that still ran into one (a program that found it by itself) downloads what its error names and says to run again.
 */
export type DriveAccess = { folder: string; drive: DriveOnDemand };

let current: DriveAccess | null = null;

export const setDriveAccess = (access: DriveAccess | null): void => {
  current = access;
};

const SHELL_TOOLS = new Set(["Bash", "exec_command", "$sh", "shell", "bash"]);
// Commands that only look at names, sizes and times (or move and delete them): naming a file to these doesn't need
// its bytes. A segment that runs anything else (or find with -exec) does.
const METADATA_COMMANDS = new Set([
  "ls", "stat", "du", "find", "rm", "mv", "rmdir", "mkdir", "touch", "test", "[", "realpath", "readlink", "basename",
  "dirname", "echo", "printf", "cd", "pwd", "chmod", "chown", "ln", "tree", "df", "which", "type", "true", "false",
]);
const GLOB_LIMIT = 200;
// How long a tool call waits for Drive files to come down before it runs anyway (they keep downloading, and the result
// says so): Drive must never hold up a tool call for long, whatever the network or the sync is doing.
const PREPARE_WAIT_MS = 90_000;
const RECOVER_WAIT_MS = 30_000;
// Unix and Windows wordings: "Permission denied", EACCES/EPERM, cmd's "Access is denied.", PowerShell's and .NET's
// "Access to the path '…' is denied."
const DENIED = /permission denied|EACCES|EPERM|operation not permitted|access is denied|access to the path .* is denied/i;

const regexEscape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const homeShort = (folder: string): string | null => {
  const home = process.env.HOME || process.env.USERPROFILE || "";
  return home && folder.startsWith(home + path.sep) ? `~${folder.slice(home.length)}` : null;
};

/** The parts of a shell command that may read file contents (segments running a metadata-only command dropped). */
const contentSegments = (command: string): string => {
  const segments = command.split(/(?:\|\||&&|[;|&\n])/);
  return segments
    .filter((segment) => {
      const words = segment.trim().split(/\s+/).filter((word) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(word));
      while (words.length > 0 && ["sudo", "time", "command", "builtin", "exec", "nice", "nohup"].includes(words[0]!)) words.shift();
      const head = path.basename(words[0] ?? "");
      if (!METADATA_COMMANDS.has(head)) return true;
      return head === "find" && /\s-(?:exec|execdir|ok)\b/.test(segment);
    })
    .join("\n");
};

/** How a file under the Drive folder can be written in a command or code: every prefix a text may use for the folder. */
const folderPrefixes = (folder: string): string[] => {
  const short = homeShort(folder);
  return [
    `${folder}/`,
    ...(short ? [`${short}/`] : []),
    "$STELLA_DRIVE/",
    "${STELLA_DRIVE}/",
    '$STELLA_DRIVE"/',
    '${STELLA_DRIVE}"/',
    `${path.basename(path.dirname(folder))}/${path.basename(folder)}/`,
    "%STELLA_DRIVE%\\",
    "$env:STELLA_DRIVE\\",
    "$env:STELLA_DRIVE/",
    "stella://drive/",
    "$HOME/.stella/drive/",
    "${HOME}/.stella/drive/",
  ];
};

const mentionsDrive = (text: string, folder: string, cwdInside: boolean): boolean =>
  cwdInside || text.includes(folder) || /STELLA_DRIVE|stella:\/\/drive\/|\.stella[\\/]drive/.test(text);

/** Text variants a path may appear in: as written, with shell escapes undone, and with URL escapes undone. */
const variants = (text: string): string[] => {
  const out = [text];
  const unescaped = text.replace(/\\([ '"()&;$`\\[\]])/g, "$1");
  if (unescaped !== text) out.push(unescaped);
  try {
    const decoded = text.replace(/stella:\/\/drive\/[^\s'"`)<>\]]+/g, (link) => decodeURI(link));
    if (decoded !== text) out.push(decoded);
  } catch {
    // A malformed escape: the text as written is enough.
  }
  return out.map((variant) => variant.replace(/\\/g, "/"));
};

const BOUNDARY_BEFORE = `(?:^|[\\s'"\`=(:,<>])`;
const BOUNDARY_AFTER = `(?=$|[\\s'"\`);,|&<>\\]])`;

/** Drive paths (relative to the Drive) from `candidates` that a text names, folder-anchored or relative to cwd. */
export const drivePathsNamed = (text: string, folder: string, candidates: readonly string[], cwd?: string): string[] => {
  if (!text || candidates.length === 0) return [];
  const resolvedCwd = cwd ? path.resolve(cwd) : null;
  const cwdInside = Boolean(resolvedCwd && (resolvedCwd === folder || resolvedCwd.startsWith(folder + path.sep)));
  if (!mentionsDrive(text, folder, cwdInside)) return [];
  const prefixes = folderPrefixes(folder).map((prefix) => prefix.replace(/\\/g, "/"));
  const texts = variants(text);
  const found = new Set<string>();
  const envNamed = /STELLA_DRIVE/.test(text);
  for (const rel of candidates) {
    const name = rel.slice(rel.lastIndexOf("/") + 1);
    if (!texts.some((variant) => variant.includes(name))) continue;
    const hit = texts.some((variant) => {
      if (prefixes.some((prefix) => variant.includes(`${prefix}${rel}`))) return true;
      // The text names the Drive folder somewhere (checked above), and the file by its path inside it apart from that:
      // base + "a/b.mp4", join(process.env.STELLA_DRIVE, "a", "b.mp4"), ['a/b.mp4', ...] in code. A file at the top
      // of the Drive counts only quoted and with the folder named by the variable, its name alone being too common.
      const parts = rel.split("/").map(regexEscape).join(`(?:/|["'\`]\\s*,\\s*["'\`])`);
      if ((rel.includes("/") || envNamed) && new RegExp(`["'\`]${parts}["'\`]`).test(variant)) return true;
      if (cwdInside && resolvedCwd) {
        const relative = path.relative(resolvedCwd, path.join(folder, ...rel.split("/"))).split(path.sep).join("/");
        if (!relative.startsWith("..") && new RegExp(`${BOUNDARY_BEFORE}(?:\\./)?${regexEscape(relative)}${BOUNDARY_AFTER}`).test(variant)) return true;
      }
      return false;
    });
    if (hit) found.add(rel);
  }
  // Globs under the folder: every matching file, up to a limit (a pattern over a whole library is left to fail).
  for (const variant of texts) {
    for (const prefix of prefixes) {
      const pattern = new RegExp(`${regexEscape(prefix)}([^\\s'"\`;|&<>()]*[*?[][^\\s'"\`;|&<>()]*)`, "g");
      for (const match of variant.matchAll(pattern)) {
        const glob = match[1]!;
        const source = glob
          .split("")
          .map((char) => (char === "*" ? "[^/]*" : char === "?" ? "[^/]" : char === "[" || char === "]" ? char : regexEscape(char)))
          .join("")
          .replace(/\[\^\/\]\*\[\^\/\]\*/g, ".*");
        let matcher: RegExp;
        try {
          matcher = new RegExp(`^${source}$`);
        } catch {
          continue;
        }
        const matched = candidates.filter((rel) => matcher.test(rel));
        if (matched.length <= GLOB_LIMIT) for (const rel of matched) found.add(rel);
      }
    }
  }
  return [...found];
};

/** Drive paths an error output names on a line saying access was denied. */
const deniedPathsIn = (output: string, folder: string, candidates: readonly string[], cwd?: string): string[] => {
  const lines = output.split("\n").filter((line) => DENIED.test(line));
  if (lines.length === 0) return [];
  // Windows programs name paths with "\".
  const text = lines.join("\n").replace(/\\/g, "/");
  const anchored = drivePathsNamed(text, folder, candidates, cwd);
  if (anchored.length > 0) return anchored;
  // A program that opened the file by a path of its own making may name only part of it: a candidate whose last two
  // segments (or whole name, when it is distinctive) appear on such a line.
  return candidates.filter((rel) => {
    const segments = rel.split("/");
    const tail = segments.slice(-2).join("/");
    const name = segments.at(-1)!;
    return segments.length > 1 ? text.includes(tail) : name.length >= 6 && text.includes(name);
  }).slice(0, 20);
};

const textOf = (toolName: string, args: Record<string, unknown>, folder?: string): { text: string; shell: boolean; cwd?: string } => {
  const shell = SHELL_TOOLS.has(toolName);
  const cwd = [args.workdir, args.cwd, args.working_directory].find((value): value is string => typeof value === "string" && value.trim() !== "");
  if (shell) {
    const command = [args.cmd, args.command].find((value): value is string => typeof value === "string") ?? "";
    // "cd <somewhere in the Drive> && …": what follows is relative to there.
    const into = folder ? /(?:^|[;&|\n]\s*)cd\s+("[^"]+"|'[^']+'|\S+)/.exec(command)?.[1]?.replace(/^["']|["']$/g, "") : undefined;
    const home = process.env.HOME || process.env.USERPROFILE || "";
    const resolved = into && folder
      ? into.replace(/^~(?=\/|$)/, home).replace(/^\$\{?STELLA_DRIVE\}?/, folder).replace(/^\$\{?HOME\}?/, home)
      : undefined;
    const cdCwd = resolved && path.isAbsolute(resolved) ? path.resolve(resolved) : undefined;
    const at = cdCwd ?? cwd;
    return { text: contentSegments(command), shell, ...(at ? { cwd: at } : {}) };
  }
  const strings: string[] = [];
  const collect = (value: unknown, depth: number) => {
    if (depth > 6 || strings.length > 2_000) return;
    if (typeof value === "string") strings.push(value);
    else if (Array.isArray(value)) for (const entry of value) collect(entry, depth + 1);
    else if (value && typeof value === "object") for (const entry of Object.values(value)) collect(entry, depth + 1);
  };
  collect(args, 0);
  // A bare path argument (Read's file_path) names the file however it is written.
  const pathArgs = [args.file_path, args.path, args.filePath].filter((value): value is string => typeof value === "string");
  return { text: [...strings, ...pathArgs.map((value) => `${value} `)].join("\n"), shell, ...(cwd ? { cwd } : {}) };
};

/** work's answer, or "late" once ms have passed (work carries on by itself). */
const within = async <T>(work: Promise<T>, ms: number): Promise<T | "late"> => {
  work.catch(() => undefined);
  let stopTimer = () => {};
  const late = new Promise<"late">((resolve) => {
    stopTimer = forkDelayed(ms, () => resolve("late"));
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    stopTimer();
  }
};

const listNames = (paths: readonly string[]): string =>
  `${paths.slice(0, 5).join(", ")}${paths.length > 5 ? ` and ${paths.length - 5} more` : ""}`;

/** Ensures paths are local, waiting at most ms; "late" when they were still on their way. */
const ensureWithin = async (access: DriveAccess, paths: string[], ms: number, signal?: AbortSignal): Promise<DriveLocalResult[] | "late"> => {
  const answer = await within(access.drive.ensureLocal(paths, signal ? { signal } : undefined), ms);
  if (answer === "late") console.warn(`[drive-access] still downloading after ${ms}ms, the tool call goes on: ${listNames(paths)}`);
  return answer;
};

const stillComing = (paths: readonly string[], ms: number): string =>
  `Stella Drive: ${listNames(paths)} ${paths.length === 1 ? "is" : "are"} kept online only on this computer and still downloading after ${Math.round(ms / 1000)}s, so this ran without waiting for ${paths.length === 1 ? "it" : "them"}; ${paths.length === 1 ? "it keeps" : "they keep"} downloading. Run it again in a moment if it needed ${paths.length === 1 ? "that file" : "those files"}.`;

const describeFailures = (failures: Array<Extract<DriveLocalResult, { state: "failed" }>>): string => {
  const names = failures.slice(0, 5).map((failure) => failure.path).join(", ");
  const more = failures.length > 5 ? ` and ${failures.length - 5} more` : "";
  return failures.every((failure) => failure.offline)
    ? `Stella Drive: ${names}${more} ${failures.length === 1 ? "is" : "are"} kept online only and this computer can't reach Stella Drive right now, so ${failures.length === 1 ? "it" : "they"} can't be opened until it is back online.`
    : `Stella Drive: couldn't download ${names}${more} (${failures[0]!.error}).`;
};

/**
 * Before a tool runs: downloads the online-only Drive files its arguments name, and records the use of the Drive
 * files it names that are already here (so they stay). Returns a note for the result when some couldn't come down.
 */
export const prepareDriveFiles = async (
  toolName: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<string | null> => {
  const access = current;
  if (!access) return null;
  const { text, cwd } = textOf(toolName, args, access.folder);
  const resolvedCwd = cwd ? path.resolve(cwd) : null;
  if (!mentionsDrive(text, access.folder, Boolean(resolvedCwd?.startsWith(access.folder)))) return null;
  const kept = drivePathsNamed(text, access.folder, access.drive.keptPaths(), cwd);
  if (kept.length > 0) access.drive.markUsed(kept);
  const named = drivePathsNamed(text, access.folder, access.drive.onlineOnlyPaths(), cwd);
  if (named.length === 0) return null;
  const results = await ensureWithin(access, named, PREPARE_WAIT_MS, signal);
  if (results === "late") return stillComing(named, PREPARE_WAIT_MS);
  const failures = results.filter((result): result is Extract<DriveLocalResult, { state: "failed" }> => result.state === "failed");
  return failures.length > 0 ? describeFailures(failures) : null;
};

/**
 * After a tool ran: when its output says access was denied to Drive files kept online only, downloads them and
 * returns a note telling to run it again.
 */
export const recoverDriveFiles = async (
  toolName: string,
  args: Record<string, unknown>,
  output: string,
  signal?: AbortSignal,
): Promise<string | null> => {
  const access = current;
  if (!access || !DENIED.test(output)) return null;
  const online = access.drive.onlineOnlyPaths();
  if (online.length === 0) return null;
  const { cwd } = textOf(toolName, args, access.folder);
  const named = deniedPathsIn(output, access.folder, online, cwd);
  if (named.length === 0) return null;
  const results = await ensureWithin(access, named, RECOVER_WAIT_MS, signal);
  if (results === "late") return stillComing(named, RECOVER_WAIT_MS);
  const failures = results.filter((result): result is Extract<DriveLocalResult, { state: "failed" }> => result.state === "failed");
  const downloaded = results.filter((result) => result.state === "downloaded").map((result) => result.path);
  const notes: string[] = [];
  if (downloaded.length > 0) {
    notes.push(
      `Stella Drive: ${downloaded.slice(0, 5).join(", ")}${downloaded.length > 5 ? ` and ${downloaded.length - 5} more` : ""} ${downloaded.length === 1 ? "was" : "were"} kept online only (that is why reading failed) and ${downloaded.length === 1 ? "is" : "are"} downloaded now; run it again.`,
    );
  }
  if (failures.length > 0) notes.push(describeFailures(failures));
  return notes.length > 0 ? notes.join("\n") : null;
};