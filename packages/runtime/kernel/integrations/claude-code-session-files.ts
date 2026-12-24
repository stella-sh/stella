import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { mkdirSync, promises as fs, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CLAUDE_SESSION_MAX_FILES,
  claudeProjectSlot,
  isClaudeSessionFilePath,
} from "@stella/contracts/backend/claude-sessions";
import { isStandInActive } from "@stella/contracts/stand-in";
import { STEP_CUTS, type StepCutCause } from "@stella/contracts/step-cuts";
import { selectClaudeCli, type ClaudeCliLaunch } from "./claude-cli-launch.js";
import { claudeCliCommand } from "./stand-in/claude-cli-launch.js";

const MAX_SIDECAR_DEPTH = 4;
const REPLY_HASH_LIMIT = 400;

export const claudeConfigRoot = (configDir: string | null | undefined): string =>
  configDir?.trim() ||
  process.env.CLAUDE_CONFIG_DIR?.trim() ||
  path.join(os.homedir(), ".claude");

export const resolveClaudeWorkingFolder = async (cwd: string): Promise<string> => {
  const absolute = path.resolve(cwd);
  try {
    return await fs.realpath(absolute);
  } catch {
    return absolute;
  }
};

export const claudeSessionProjectDir = (
  configDir: string | null | undefined,
  workingFolder: string,
): string =>
  path.join(claudeConfigRoot(configDir), "projects", claudeProjectSlot(workingFolder));

export const claudeSessionFileAbsolutePath = (
  projectDir: string,
  relativePath: string,
): string => path.join(projectDir, ...relativePath.split("/"));

export const claudeRestoreBackupPath = (absolute: string, now: number): string => `${absolute}.pre-restore-${now}`;
const CLAUDE_RESTORE_BACKUP = /\.pre-restore-\d+$/;

const MAX_SIDECAR_FILES = CLAUDE_SESSION_MAX_FILES - 1;

const walkSidecar = async (
  root: string,
  relative: string,
  depth: number,
  out: string[],
): Promise<void> => {
  if (depth > MAX_SIDECAR_DEPTH || out.length >= MAX_SIDECAR_FILES) return;
  let entries: import("node:fs").Dirent[];
  try {
    entries = await fs.readdir(path.join(root, ...relative.split("/")), {
      withFileTypes: true,
    });
  } catch {
    return;
  }
  entries.sort((left, right) => left.name.localeCompare(right.name));
  for (const entry of entries) {
    if (out.length >= MAX_SIDECAR_FILES) return;
    if (CLAUDE_RESTORE_BACKUP.test(entry.name)) continue;
    const child = `${relative}/${entry.name}`;
    if (entry.isDirectory()) {
      await walkSidecar(root, child, depth + 1, out);
    } else if (entry.isFile()) {
      out.push(child);
    }
  }
};

export const listClaudeSessionFiles = async (
  projectDir: string,
  sessionId: string,
): Promise<string[]> => {
  const sidecar: string[] = [];
  await walkSidecar(projectDir, sessionId, 1, sidecar);
  const main = `${sessionId}.jsonl`;
  let hasMain = false;
  try {
    hasMain = (await fs.lstat(path.join(projectDir, main))).isFile();
  } catch {
    hasMain = false;
  }
  return [
    ...(hasMain ? [main] : []),
    ...sidecar.filter((entry) => isClaudeSessionFilePath(sessionId, entry)),
  ];
};

/** What a restore or a move put aside of this session, with the path each file had. */
export const listClaudeSetAsideFiles = async (
  projectDir: string,
  sessionId: string,
): Promise<Array<{ path: string; absolute: string }>> => {
  const found: Array<{ path: string; absolute: string }> = [];
  const walk = async (relative: string, depth: number): Promise<void> => {
    const entries = await fs.readdir(path.join(projectDir, relative), { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const child = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (depth < MAX_SIDECAR_DEPTH && (relative || entry.name === sessionId)) await walk(child, depth + 1);
      } else if (entry.isFile() && CLAUDE_RESTORE_BACKUP.test(entry.name)) {
        const original = child.replace(CLAUDE_RESTORE_BACKUP, "");
        if (isClaudeSessionFilePath(sessionId, original)) found.push({ path: original, absolute: path.join(projectDir, child) });
      }
    }
  };
  await walk("", 0);
  return found;
};

type SelectedCli = Pick<ClaudeCliLaunch, "executable" | "identity" | "version">;

type DiskCliFlagsEntry = {
  executable: string;
  realPath: string;
  mtimeMs: number;
  size: number;
  version: string;
  identity: string;
  options: string[];
  takesSystemPromptFile: boolean;
};

type DiskCliFlagsCache = {
  version: 1;
  lastExecutable?: string;
  lastPathEnv?: string;
  entries: Record<string, DiskCliFlagsEntry>;
};

const cliFlagsCacheFile = (): string => {
  const dataDir = process.env.STELLA_DATA_DIR?.trim() || path.join(os.homedir(), ".stella");
  return path.join(dataDir, "cache", "claude-cli", "cli-flags-v1.json");
};

let diskFlagsCache: { file: string; data: DiskCliFlagsCache } | null = null;

const readDiskFlagsCache = (): DiskCliFlagsCache => {
  const file = cliFlagsCacheFile();
  if (diskFlagsCache && diskFlagsCache.file === file) return diskFlagsCache.data;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<DiskCliFlagsCache>;
    if (raw && raw.version === 1 && raw.entries && typeof raw.entries === "object") {
      const data: DiskCliFlagsCache = {
        version: 1,
        ...(typeof raw.lastExecutable === "string" ? { lastExecutable: raw.lastExecutable } : {}),
        ...(typeof raw.lastPathEnv === "string" ? { lastPathEnv: raw.lastPathEnv } : {}),
        entries: raw.entries,
      };
      diskFlagsCache = { file, data };
      return data;
    }
  } catch {}
  const empty: DiskCliFlagsCache = { version: 1, entries: {} };
  diskFlagsCache = { file, data: empty };
  return empty;
};

const writeDiskFlagsCache = (data: DiskCliFlagsCache): void => {
  const file = cliFlagsCacheFile();
  diskFlagsCache = { file, data };
  const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
    renameSync(tmp, file);
  } catch {
    try {
      rmSync(tmp, { force: true });
    } catch {}
  }
};

const statCliBinarySync = (executable: string): { realPath: string; mtimeMs: number; size: number } | null => {
  try {
    const realPath = realpathSync(executable);
    const st = statSync(realPath);
    if (!st.isFile()) return null;
    return { realPath, mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    return null;
  }
};

const matchDiskEntry = (executable: string): DiskCliFlagsEntry | null => {
  if (isStandInActive(process.env)) return null;
  const cache = readDiskFlagsCache();
  const entry = cache.entries[executable];
  if (!entry) return null;
  const st = statCliBinarySync(executable);
  if (!st || st.realPath !== entry.realPath || st.mtimeMs !== entry.mtimeMs || st.size !== entry.size) {
    return null;
  }
  return entry;
};

const SELECTED_CLI_CACHE_TTL_MS = 60_000;
let selectedCliCache: { value: SelectedCli | null; expiresAt: number; mtimeMs?: number } | null = null;
let selectedCliInflight: Promise<SelectedCli | null> | null = null;

const selectedCli = async (): Promise<SelectedCli | null> => {
  const now = Date.now();
  if (selectedCliCache && selectedCliCache.expiresAt > now) {
    if (!selectedCliCache.value) return null;
    try {
      const stat = await fs.stat(selectedCliCache.value.executable);
      if (selectedCliCache.mtimeMs === undefined || stat.mtimeMs === selectedCliCache.mtimeMs) {
        return selectedCliCache.value;
      }
    } catch {
      // Binary disappeared; re-probe below.
    }
  }
  // Cold-worker fast path: validate last known claude binary via realpath + stat against disk cache
  // so fresh workers don't block on `claude --version` when the binary and PATH haven't changed.
  if (!isStandInActive(process.env)) {
    const cache = readDiskFlagsCache();
    const pathEnv = process.env.PATH ?? "";
    if (cache.lastExecutable && cache.lastPathEnv === pathEnv) {
      const entry = matchDiskEntry(cache.lastExecutable);
      if (entry) {
        const selected: SelectedCli = {
          executable: entry.executable,
          identity: entry.identity,
          version: entry.version,
        };
        selectedCliCache = {
          value: selected,
          expiresAt: now + SELECTED_CLI_CACHE_TTL_MS,
          mtimeMs: entry.mtimeMs,
        };
        return selected;
      }
    }
  }
  if (selectedCliInflight) return await selectedCliInflight;
  selectedCliInflight = selectClaudeCli({ repair: "none" })
    .then(async (found) => {
      let mtimeMs: number | undefined;
      if (found) {
        try {
          mtimeMs = (await fs.stat(found.executable)).mtimeMs;
        } catch {}
      }
      selectedCliCache = { value: found, expiresAt: Date.now() + SELECTED_CLI_CACHE_TTL_MS, mtimeMs };
      return found;
    })
    .catch(() => null)
    .finally(() => {
      selectedCliInflight = null;
    });
  return await selectedCliInflight;
};

type ParsedCliFlags = {
  options: Set<string>;
  takesSystemPromptFile: boolean;
};

const parseHelpFlags = (help: string): ParsedCliFlags => {
  const tokens = help.split(/[\s,]+/);
  const options = new Set<string>();
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token.startsWith("-")) options.add(token);
  }
  const takesSystemPromptFile =
    help.includes("--system-prompt-file") || help.includes("--system-prompt[-file]");
  return { options, takesSystemPromptFile };
};

let parsedFlagsCache: { identity: string; value: Promise<ParsedCliFlags> } | null = null;

const readCliHelpText = (executable: string): Promise<string> =>
  new Promise((resolve) => {
    const command = claudeCliCommand(executable, ["--help"]);
    execFile(
      command.command,
      command.args,
      { timeout: 15_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
      (error, stdout) => {
        if (error) console.warn(`[claude-code] \`claude --help\` failed; asking again next time: ${error.message}`);
        resolve(error ? "" : String(stdout ?? ""));
      },
    );
  });

const claudeCliFlags = async (given?: SelectedCli | null): Promise<ParsedCliFlags> => {
  const selected = given ?? (await selectedCli());
  if (!selected) return { options: new Set(), takesSystemPromptFile: false };
  if (parsedFlagsCache?.identity === selected.identity) {
    return await parsedFlagsCache.value;
  }
  const diskEntry = matchDiskEntry(selected.executable);
  if (diskEntry && diskEntry.identity === selected.identity) {
    const parsed: ParsedCliFlags = {
      options: new Set(diskEntry.options),
      takesSystemPromptFile: diskEntry.takesSystemPromptFile,
    };
    parsedFlagsCache = { identity: selected.identity, value: Promise.resolve(parsed) };
    return parsed;
  }
  const value = readCliHelpText(selected.executable).then((help) => {
    const parsed = parseHelpFlags(help);
    if (!isStandInActive(process.env) && help.length > 0) {
      const st = statCliBinarySync(selected.executable);
      if (st) {
        const cache = readDiskFlagsCache();
        cache.lastExecutable = selected.executable;
        cache.lastPathEnv = process.env.PATH ?? "";
        cache.entries[selected.executable] = {
          executable: selected.executable,
          realPath: st.realPath,
          mtimeMs: st.mtimeMs,
          size: st.size,
          version: selected.version,
          identity: selected.identity,
          options: [...parsed.options],
          takesSystemPromptFile: parsed.takesSystemPromptFile,
        };
        writeDiskFlagsCache(cache);
      }
    }
    return parsed;
  });
  const entry = { identity: selected.identity, value };
  parsedFlagsCache = entry;
  const parsed = await value;
  // A probe that failed (timed out on a busy first start, say) isn't the CLI's answer: ask again next time.
  if (parsed.options.size === 0 && parsedFlagsCache === entry) parsedFlagsCache = null;
  return parsed;
};

export const claudeCliVersion = async (given?: SelectedCli | null): Promise<string> =>
  (given ?? (await selectedCli()))?.version ?? "unknown";

export const claudeCliHasOption = async (
  option: string,
  given?: SelectedCli | null,
): Promise<boolean> => (await claudeCliFlags(given)).options.has(option);

/**
 * `--system-prompt-file` is a print-mode option `--help` names only inside
 * another option's text ("--system-prompt[-file]").
 */
export const claudeCliTakesSystemPromptFile = async (given?: SelectedCli | null): Promise<boolean> =>
  (await claudeCliFlags(given)).takesSystemPromptFile;

export const compareClaudeCliVersions = (left: string, right: string): number => {
  const parse = (value: string) =>
    (/^(\d+)\.(\d+)\.(\d+)/.exec(value) ?? []).slice(1, 4).map(Number);
  const a = parse(left);
  const b = parse(right);
  if (a.length !== 3 || b.length !== 3) return 0;
  for (let index = 0; index < 3; index += 1) {
    if (a[index]! !== b[index]!) return a[index]! - b[index]!;
  }
  return 0;
};

/** `--resume-session-at` is a print-mode option Claude Code leaves out of `--help`; 2.1.296 is the oldest seen with it. */
export const claudeCliResumesAtMessage = async (
  given?: SelectedCli | null,
): Promise<boolean> => {
  const version = await claudeCliVersion(given);
  return version !== "unknown" && compareClaudeCliVersions(version, "2.1.296") >= 0;
};

export const claudeCliCanResume = (local: string, origin: string): boolean => {
  if (local === "unknown" || origin === "unknown") return true;
  if (compareClaudeCliVersions(local, origin) >= 0) return true;
  const minor = (value: string) => /^(\d+)\.(\d+)\./.exec(value)?.slice(1, 3).join(".");
  return minor(local) !== undefined && minor(local) === minor(origin);
};

export const hashClaudeReplyText = (text: string): string =>
  crypto.createHash("sha256").update(text.trim()).digest("hex");

type SessionLine = Record<string, unknown>;

const parseLine = (line: string): SessionLine | null => {
  try {
    const value = JSON.parse(line) as unknown;
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as SessionLine)
      : null;
  } catch {
    return null;
  }
};

const messageOf = (entry: SessionLine): Record<string, unknown> | null => {
  const message = entry.message;
  return message && typeof message === "object" && !Array.isArray(message)
    ? (message as Record<string, unknown>)
    : null;
};

export const claudeSessionReplyHashes = (jsonl: string): string[] => {
  const byMessage = new Map<string, string[]>();
  const order: string[] = [];
  const hashes: string[] = [];
  for (const line of jsonl.split("\n")) {
    if (!line.trim()) continue;
    const entry = parseLine(line);
    if (!entry || entry.type !== "assistant" || entry.isSidechain === true) continue;
    const message = messageOf(entry);
    const content = message?.content;
    const texts = Array.isArray(content)
      ? content.flatMap((block) =>
          block &&
          typeof block === "object" &&
          (block as Record<string, unknown>).type === "text" &&
          typeof (block as Record<string, unknown>).text === "string"
            ? [String((block as Record<string, unknown>).text)]
            : [],
        )
      : typeof content === "string"
        ? [content]
        : [];
    if (texts.length === 0) continue;
    const id = typeof message?.id === "string" ? message.id : `line:${order.length}`;
    if (!byMessage.has(id)) {
      byMessage.set(id, []);
      order.push(id);
    }
    byMessage.get(id)!.push(...texts);
    for (const text of texts) {
      if (text.trim()) hashes.push(hashClaudeReplyText(text));
    }
  }
  for (const id of order) {
    const texts = byMessage.get(id) ?? [];
    if (texts.length > 1) {
      hashes.push(hashClaudeReplyText(texts.join("\n\n")));
      hashes.push(hashClaudeReplyText(texts.join("")));
    }
  }
  return [...new Set(hashes)].slice(-REPLY_HASH_LIMIT);
};

const THINKING_BLOCK_TYPES = new Set(["thinking", "redacted_thinking"]);

export const stripClaudeThinkingBlocks = (
  jsonl: string,
): { text: string; removedBlocks: number } => {
  const lines = jsonl.split("\n");
  const trailingNewline = jsonl.endsWith("\n");
  const kept: string[] = [];
  const dropped = new Map<string, string | null>();
  let removedBlocks = 0;
  const entries = lines.map((line) => (line.trim() ? parseLine(line) : null));
  entries.forEach((entry, index) => {
    const line = lines[index]!;
    if (!entry) {
      if (line.trim()) kept.push(line);
      return;
    }
    const message = messageOf(entry);
    const content = message?.content;
    if (entry.type !== "assistant" || !Array.isArray(content)) {
      kept.push(line);
      return;
    }
    const filtered = content.filter(
      (block) =>
        !(
          block &&
          typeof block === "object" &&
          THINKING_BLOCK_TYPES.has(String((block as Record<string, unknown>).type))
        ),
    );
    removedBlocks += content.length - filtered.length;
    if (filtered.length === content.length) {
      kept.push(line);
      return;
    }
    if (filtered.length === 0 && typeof entry.uuid === "string") {
      dropped.set(
        entry.uuid,
        typeof entry.parentUuid === "string" ? entry.parentUuid : null,
      );
      kept.push("");
      return;
    }
    kept.push(JSON.stringify({ ...entry, message: { ...message, content: filtered } }));
  });
  const resolveParent = (uuid: string | null): string | null => {
    let current = uuid;
    const seen = new Set<string>();
    while (current && dropped.has(current) && !seen.has(current)) {
      seen.add(current);
      current = dropped.get(current) ?? null;
    }
    return current;
  };
  const relinked = kept
    .filter((line) => line.length > 0)
    .map((line) => {
      if (dropped.size === 0) return line;
      const entry = parseLine(line);
      if (!entry || typeof entry.parentUuid !== "string" || !dropped.has(entry.parentUuid)) {
        return line;
      }
      return JSON.stringify({ ...entry, parentUuid: resolveParent(entry.parentUuid) });
    });
  return {
    text: relinked.join("\n") + (trailingNewline && relinked.length > 0 ? "\n" : ""),
    removedBlocks,
  };
};

const CLI_REFUSAL = /^The user doesn't want to (?:proceed with this tool use|take this action right now)\b/u;
const CLI_INTERRUPT = /^\[Request interrupted by user(?: for tool use)?\]$/u;

const blockText = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((part) => (part && typeof part === "object" && typeof (part as SessionLine).text === "string" ? String((part as SessionLine).text) : "")).join("\n")
      : "";

/**
 * Claude Code writes every cut of a running step down as the user turning the tool use down, whoever made it, and
 * reads that back to the model for the rest of the session. This puts what really happened in its place: `cause` for
 * the newest step, "not recorded" for older ones nobody corrected at the time.
 */
export const correctClaudeStepCuts = (jsonl: string, cause: StepCutCause = "unknown"): { text: string; corrected: number } => {
  const lines = jsonl.split("\n");
  const entries = lines.map((line) => (line.trim() ? parseLine(line) : null));
  const replies = entries.map((entry) => {
    const message = entry?.type === "assistant" && entry.isSidechain !== true ? messageOf(entry) : null;
    return message && message.model !== "<synthetic>" ? message.id : undefined;
  });
  const newestReply = replies.findLast((id) => id !== undefined);
  const newestStep = replies.indexOf(newestReply);
  let corrected = 0;
  const text = lines
    .map((line, index) => {
      const entry = entries[index];
      const message = entry?.type === "user" ? messageOf(entry) : null;
      if (!entry || !message || !Array.isArray(message.content)) return line;
      const words = STEP_CUTS[index > newestStep ? cause : "unknown"];
      let changed = false;
      const content = message.content.map((raw) => {
        const block = raw as SessionLine | null;
        const said = block?.type === "tool_result" && block.is_error === true ? blockText(block.content).trim() : "";
        if (said && (CLI_REFUSAL.test(said) || CLI_INTERRUPT.test(said))) {
          changed = true;
          return { ...block, content: words.call };
        }
        if (block?.type === "text" && typeof block.text === "string" && CLI_INTERRUPT.test(block.text.trim())) {
          changed = true;
          return { ...block, text: words.step };
        }
        return raw;
      });
      if (!changed) return line;
      corrected += 1;
      const { toolDenialKind: _denied, ...kept } = entry;
      return JSON.stringify({ ...kept, ...(typeof entry.toolUseResult === "string" ? { toolUseResult: words.call } : {}), message: { ...message, content } });
    })
    .join("\n");
  return { text, corrected };
};

export const correctClaudeStepCutsInFile = async (file: string, cause?: StepCutCause): Promise<number> => {
  let original: string;
  try {
    original = await fs.readFile(file, "utf8");
  } catch {
    return 0;
  }
  if (!original.includes("The user doesn't want to") && !original.includes("[Request interrupted by user")) return 0;
  const { text, corrected } = correctClaudeStepCuts(original, cause);
  if (corrected > 0) await writeFileAtomically(file, text);
  return corrected;
};

export const writeFileAtomically = async (
  target: string,
  data: Uint8Array | string,
): Promise<void> => {
  await fs.mkdir(path.dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.${crypto.randomUUID()}.tmp`;
  await fs.writeFile(temporary, data, { mode: 0o600 });
  await fs.rename(temporary, target);
};

export const stripClaudeThinkingFromSessionFile = async (
  file: string,
): Promise<number> => {
  let original: string;
  try {
    original = await fs.readFile(file, "utf8");
  } catch {
    return 0;
  }
  const stripped = stripClaudeThinkingBlocks(original);
  if (stripped.removedBlocks === 0) return 0;
  await writeFileAtomically(file, stripped.text);
  return stripped.removedBlocks;
};
