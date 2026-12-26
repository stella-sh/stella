import path from "node:path";
import { forkDelayed } from "@stella/node-shared/shared/effect-timers.js";

import type { DriveOnDemand, DriveLocalResult } from "./drive-sync.js";
import { tooLargeNote } from "./drive-too-large.js";

/**
 * Drive files kept online only, as tools meet them. A computer keeps only some of its Drive's bytes (see drive-sync's
 * on-demand files); the rest stand in the folder as placeholders nothing can read. Opening one downloads it: the code
 * tool's file functions and agent shells ask for the exact files as they open them (drive-open.ts). Here, around each
 * tool call, is what that doesn't cover: the files its arguments write out are fetched together beforehand (which is
 * also how a file tool's path, a Windows shell and a script's text are served), and a program that still ran into one
 * by itself has what its error names downloaded, with a note to run it again.
 */
export type DriveAccess = { folder: string; drive: DriveOnDemand; isOpen?: () => boolean; isBlocked?: () => boolean };

let current: DriveAccess | null = null;
/** The Drive is just starting: whose folder stands there isn't known yet. */
let starting = false;

export const setDriveAccess = (access: DriveAccess | null): void => {
  current = access;
  starting = false;
};
export const driveStarting = (on: boolean): void => {
  starting = on;
};

const OPEN_WAIT_MS = 15_000;
const OPEN_POLL_MS = 100;
/** Right after another account signed in, its Drive opens once nothing of the one before runs any more. */
export const driveOpened = async (signal?: AbortSignal, waitMs = OPEN_WAIT_MS): Promise<boolean> => {
  for (let waited = 0; ; waited += OPEN_POLL_MS) {
    if (!starting && current?.isOpen?.() !== false) return true;
    if (signal?.aborted || waited >= waitMs) return false;
    await new Promise<void>((resolve) => void forkDelayed(OPEN_POLL_MS, resolve));
  }
};

let waitedInVain = false;
/**
 * Before a command or a cell runs: they can reach the Drive without naming it. After a while they run without it, but
 * not while another account's folder still stands there. Returns whether they may run.
 */
export const driveOpenForWork = async (signal?: AbortSignal): Promise<boolean> => {
  if (await driveOpened(signal, waitedInVain ? 0 : OPEN_WAIT_MS)) {
    waitedInVain = false;
    return true;
  }
  if (!signal?.aborted) waitedInVain = true;
  return !starting && current?.isBlocked?.() !== true;
};
/** Before an engine with tools of its own begins: those don't come by here, so it waits as long as it takes. */
export const driveOpenForEngine = async (signal?: AbortSignal): Promise<void> => {
  while (!signal?.aborted && !(await driveOpenForWork(signal))) await driveOpened(signal, OPEN_POLL_MS * 10);
};
export const DRIVE_NOT_OPEN = "The Stella Drive isn't open yet because something from before this account signed in is still finishing. Nothing was run.";
/** Tools that run programs or code, whose text doesn't show what they open. */
export const runsPrograms = (toolName: string): boolean => SHELL_TOOLS.has(toolName) || toolName === "code" || toolName === "node_repl";

const SHELL_TOOLS = new Set(["Bash", "exec_command", "$sh", "shell", "bash"]);
// Commands that only look at names, sizes and times (or move and delete them): naming a file to these doesn't need
// its bytes. A segment that runs anything else (or find with -exec) does.
const METADATA_COMMANDS = new Set([
  "ls", "stat", "du", "find", "rm", "mv", "rmdir", "mkdir", "touch", "test", "[", "realpath", "readlink", "basename",
  "dirname", "echo", "printf", "cd", "pwd", "chmod", "chown", "ln", "tree", "df", "which", "type", "true", "false",
]);
const GLOB_LIMIT = 200;
// Commands that open files of their own finding: a script in their arguments or input, a list from a pipe, a loop's input.
const RUNS_OTHERS = /\b(?:python[\d.]*|node|bun|deno|tsx|ruby|perl|php|osascript|pwsh|powershell|xargs|parallel)\b|\s-(?:exec|execdir|ok)\b|\bdone\s*</;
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

/** Whether a tool call reads or writes in the Drive folder, as far as what it was given tells. */
export const namesDrive = (args: Record<string, unknown>, fallbackFolder?: string, workingDirectory?: string): boolean => {
  const folder = current?.folder ?? fallbackFolder;
  if (!folder) return false;
  // Text that is written somewhere, or told to a helper, may name the folder without going there.
  const { content: _content, old_string: _old, new_string: _new, edits: _edits, prompt: _prompt, message: _message, title: _title, description: _about, source: _source, data: _data, ...used } = args;
  const patch = typeof args.input === "string" && args.input.includes("*** Begin Patch") ? args.input : undefined;
  if (patch !== undefined) delete used.input;
  const { text, cwd } = textOf("", used);
  const at = path.resolve(workingDirectory ?? "", cwd ?? "");
  const files = [
    ...[args.file_path, args.path, args.filePath].filter((value): value is string => typeof value === "string"),
    ...[...(patch ?? "").matchAll(/^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/gm)].map((match) => match[1]!),
  ];
  const inside = (file: string) => `${file}${path.sep}`.toLowerCase().startsWith(`${folder}${path.sep}`.toLowerCase());
  const home = process.env.HOME || process.env.USERPROFILE || "~";
  return (
    mentionsDrive([text, ...files].join("\n"), folder, (cwd !== undefined || workingDirectory !== undefined) && inside(at)) ||
    files.some((file) => inside(path.resolve(at, file.trim().replace(/^~(?=[\\/]|$)/, home))))
  );
};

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

/** Text with its quotes, escapes and joins gone, so a path reads the way it names the file: "$D"/a\ b, join(d, "a", "b"). */
const plainText = (text: string): string[] => {
  const joined = text.replace(/["'`]\s*[,+]\s*["'`]/g, "/").replace(/\\([ '"()&;$`[\]])/g, "$1").replace(/["'`]/g, "").replace(/\\/g, "/");
  const out = [joined];
  try {
    const decoded = joined.replace(/stella:\/\/drive\/[^\s)<>\]]+/g, (link) => decodeURI(link));
    if (decoded !== joined) out.push(decoded);
  } catch {
    // A malformed escape: the text as written is enough.
  }
  return out;
};

type DriveTree = Map<string, DriveTree | null>;

/**
 * What a text names in the Drive, found by walking the Drive's own names from each place the text names the Drive, so
 * spaces and quotes don't matter: files written out in full, and for a path that ends in something only running it
 * tells (a wildcard, a variable), the folder up to there. The whole Drive is never named this way.
 */
export const driveFoldersNamed = (text: string, folder: string, candidates: readonly string[], cwd?: string): { files: string[]; folders: string[] } => {
  const files = new Set<string>(drivePathsNamed(text, folder, candidates, cwd));
  const folders = new Set<string>();
  if (!text || candidates.length === 0 || !mentionsDrive(text, folder, false)) return { files: [...files], folders: [] };
  const tree: DriveTree = new Map();
  for (const rel of candidates) {
    let at = tree;
    const segments = rel.split("/");
    for (const [index, segment] of segments.entries()) {
      if (index === segments.length - 1) at.set(segment, null);
      else {
        let next = at.get(segment);
        if (!next) at.set(segment, (next = new Map()));
        at = next;
      }
    }
  }
  const prefixes = [...new Set(folderPrefixes(folder).map((prefix) => prefix.replace(/\\/g, "/").replace(/"/g, "")))];
  for (const plain of plainText(text)) {
    // The variable alone, then the path: os.environ[STELLA_DRIVE] + /a, process.env.STELLA_DRIVE, a/b
    const normal = plain.replace(/STELLA_DRIVE[\])}]*\s*[,+/]?\s*\/?/g, "$STELLA_DRIVE/").replace(/\$+(?:\{|env:)?\$/g, "$");
    for (const prefix of prefixes) {
      for (let from = normal.indexOf(prefix); from !== -1; from = normal.indexOf(prefix, from + prefix.length)) {
        let at: DriveTree | null = tree;
        let cursor = from + prefix.length;
        const walked: string[] = [];
        while (at) {
          let name = "";
          for (const child of at.keys()) {
            if (child.length > name.length && normal.startsWith(child, cursor) && /^(?:$|[/\s,;)|&<>\]])/.test(normal.slice(cursor + child.length, cursor + child.length + 1))) name = child;
          }
          if (!name) break;
          at = at.get(name) ?? null;
          walked.push(name);
          cursor += name.length;
          if (normal[cursor] !== "/") break;
          cursor += 1;
        }
        if (walked.length === 0) continue;
        (at ? folders : files).add(walked.join("/"));
      }
    }
  }
  return { files: [...files], folders: [...folders] };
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

/** The online-only files of what a text names, its folders whole up to a limit. */
const filesUnder = (named: { files: string[]; folders: string[] }, online: readonly string[]): string[] => {
  const inside = online.filter((path) => named.folders.some((dir) => path.startsWith(`${dir}/`)));
  return [...new Set([...named.files, ...(inside.length <= GLOB_LIMIT ? inside : [])])];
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
    const content = contentSegments(command);
    // `find … | xargs cat`: the folder is in the part that only looks.
    return { text: /\b(?:xargs|parallel)\b|\s-(?:exec|execdir|ok)\b/.test(command) ? command : content, shell, ...(at ? { cwd: at } : {}) };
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

export const describeDriveFailures = (failures: Array<Extract<DriveLocalResult, { state: "failed" }>>): string => {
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
  const { text, cwd, shell } = textOf(toolName, args, access.folder);
  const resolvedCwd = cwd ? path.resolve(cwd) : null;
  if (!mentionsDrive(text, access.folder, Boolean(resolvedCwd?.startsWith(access.folder)))) return null;
  const kept = drivePathsNamed(text, access.folder, access.drive.keptPaths(), cwd);
  if (kept.length > 0) access.drive.markUsed(kept);
  const online = access.drive.onlineOnlyPaths();
  const named = drivePathsNamed(text, access.folder, online, cwd);
  // A path only running it completes: the code tool and agent shells ask for the exact file themselves as they open
  // it. A Windows shell, and a program given its script or its files by the command, open theirs with nothing asking.
  if (shell && (process.platform === "win32" || RUNS_OTHERS.test(text))) {
    for (const path of filesUnder(driveFoldersNamed(text, access.folder, online, cwd), online)) if (!named.includes(path)) named.push(path);
  }
  if (named.length === 0) return null;
  const results = await ensureWithin(access, named, PREPARE_WAIT_MS, signal);
  if (results === "late") return stillComing(named, PREPARE_WAIT_MS);
  const failures = results.filter((result): result is Extract<DriveLocalResult, { state: "failed" }> => result.state === "failed");
  return failures.length > 0 ? describeDriveFailures(failures) : null;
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
  if (failures.length > 0) notes.push(describeDriveFailures(failures));
  return notes.length > 0 ? notes.join("\n") : null;
};
/**
 * After a tool ran: Drive files it wrote that are over the plan's per-file limit never upload, so the agent hears it
 * now (to make a smaller copy or say so) rather than linking a file the user's phone can't get.
 */
export const noteTooLargeDriveFiles = async (sinceMs: number): Promise<string | null> => {
  const access = current;
  if (!access?.drive.tooLargeSince) return null;
  return tooLargeNote(await access.drive.tooLargeSince(sinceMs));
};
