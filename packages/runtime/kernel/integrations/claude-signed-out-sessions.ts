import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { signedOutClaudeFoldersBeside } from "@stella/node-shared/integrations/claude-signed-out-folders.js";
import { sleep } from "@stella/node-shared/shared/effect-timers.js";
import { pidIsAlive } from "@stella/node-shared/shared/process-identity.js";
import { claudeRestoreBackupPath, claudeSessionProjectDir, resolveClaudeWorkingFolder } from "./claude-code-session-files.js";
import { claudeSessionSyncSink } from "./claude-code-session-sync-sink.js";

const SESSION_DATA = ["projects", "file-history", "session-env", "tasks", "todos", "plans", "history.jsonl"];
const CLOSING_WAIT_MS = 5_000;
const CLOSING_CHECK_MS = 100;
const JUST_WRITTEN_MS = 10 * 60_000;
const KEEP_DAYS = 365;

const writtenLately = (folder: string): boolean => {
  const since = Date.now() - JUST_WRITTEN_MS;
  try {
    const projects = path.join(folder, "projects");
    return readdirSync(projects).some((project) =>
      readdirSync(path.join(projects, project)).some((name) => name.endsWith(".jsonl") && statSync(path.join(projects, project, name)).mtimeMs > since),
    );
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
};

/**
 * The sessions Claude Code has open in this folder, from the `sessions/<pid>.json` each of its processes keeps. A
 * version that keeps none leaves only what was written lately to go by.
 */
const openSessions = (folder: string): string[] => {
  let names: string[];
  try {
    names = readdirSync(path.join(folder, "sessions"));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" && !writtenLately(folder) ? [] : ["unknown"];
  }
  const bootedAt = Date.now() - os.uptime() * 1_000;
  return names.flatMap((name) => {
    const pid = Number(/^(\d+)\.json$/u.exec(name)?.[1]);
    if (!pid || !pidIsAlive(pid)) return [];
    try {
      const open = JSON.parse(readFileSync(path.join(folder, "sessions", name), "utf8")) as { sessionId?: unknown; startedAt?: unknown };
      if (typeof open.startedAt === "number" && open.startedAt < bootedAt) return [];
      return [typeof open.sessionId === "string" ? open.sessionId : "unknown"];
    } catch {
      return ["unknown"];
    }
  });
};

const statOf = (file: string) => {
  try {
    return lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
};

/** Renames `from` to `to`, folders into each other. What is already there stays, and the other one goes beside it. True: nothing is left. */
const moveInto = (from: string, to: string): boolean => {
  try {
    const source = statOf(from);
    if (!source) return true;
    const target = statOf(to);
    if (!target) {
      mkdirSync(path.dirname(to), { recursive: true });
      renameSync(from, to);
      return true;
    }
    if (!source.isDirectory() || !target.isDirectory()) {
      renameSync(from, claudeRestoreBackupPath(to, Date.now()));
      return true;
    }
    let whole = true;
    const names = new Set(readdirSync(from));
    for (const name of names) {
      if (names.has(`${name}.jsonl`)) continue;
      // A session's side files are in `<session>/`, beside its `<session>.jsonl`.
      if (!moveTogether(from, to, name.endsWith(".jsonl") ? [name.slice(0, -".jsonl".length), name] : [name])) whole = false;
    }
    if (!whole) return false;
    rmdirSync(from);
    return true;
  } catch (error) {
    console.warn("[claude-accounts] a signed-out folder's file stays for now", { file: path.basename(from), code: (error as NodeJS.ErrnoException).code });
    return false;
  }
};

/** All of them or none: what already went goes back when a later one can't, so a session keeps its side files. */
const moveTogether = (from: string, to: string, names: string[]): boolean => {
  const went: string[] = [];
  for (const name of names) {
    const fresh = existsSync(path.join(from, name)) && !existsSync(path.join(to, name));
    if (moveInto(path.join(from, name), path.join(to, name))) {
      if (fresh) went.push(name);
      continue;
    }
    for (const back of went.reverse()) moveInto(path.join(to, back), path.join(from, back));
    return false;
  }
  return true;
};

const settingsOf = (folder: string): Record<string, unknown> => {
  const file = path.join(folder, "settings.json");
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>) : {};
};

/**
 * Claude Code deletes sessions older than `cleanupPeriodDays` (30 when unset) as it starts, by their file dates, which
 * a rename keeps. So the new folder keeps them as long as the old one did, and long where neither says.
 */
const keepAsLong = (from: string, to: string): boolean => {
  try {
    const settings = settingsOf(to);
    const days = [settingsOf(from), settings].map((entry) => Number(entry.cleanupPeriodDays) || 0);
    const cleanupPeriodDays = Math.max(...days) || KEEP_DAYS;
    if (settings.cleanupPeriodDays === cleanupPeriodDays) return true;
    const file = path.join(to, "settings.json");
    const target = existsSync(file) ? realpathSync(file) : file;
    const temporary = `${target}.${process.pid}.tmp`;
    try {
      writeFileSync(temporary, `${JSON.stringify({ ...settings, cleanupPeriodDays }, null, 2)}\n`, { mode: 0o600 });
      renameSync(temporary, target);
    } finally {
      rmSync(temporary, { force: true });
    }
    return true;
  } catch (error) {
    console.warn("[claude-accounts] a signed-out folder's sessions stay for now: its settings couldn't be taken over", { code: (error as NodeJS.ErrnoException).code });
    return false;
  }
};

const emptied = new Set<string>();

/**
 * Takes over the sessions of this account's signed-out folders: renamed, never copied or deleted. A folder Claude Code
 * still runs in stays as it is for a later turn, except for the session this turn resumes once its own process is gone.
 */
export const takeOverSignedOutClaudeSessions = async (
  login: { configDir?: string | null; email?: string },
  resuming?: { sessionId: string; cwd: string },
): Promise<void> => {
  const to = login.configDir;
  if (!to || !login.email) return;
  for (const from of signedOutClaudeFoldersBeside(to, login.email)) {
    if (emptied.has(from)) continue;
    const transcript = resuming
      ? path.join(claudeSessionProjectDir(from, await resolveClaudeWorkingFolder(resuming.cwd)), `${resuming.sessionId}.jsonl`)
      : undefined;
    const wanted = transcript && existsSync(transcript) ? resuming : undefined;
    let open = openSessions(from);
    for (let waited = 0; wanted && open.includes(wanted.sessionId) && waited < CLOSING_WAIT_MS; waited += CLOSING_CHECK_MS) {
      await sleep(CLOSING_CHECK_MS);
      open = openSessions(from);
    }
    let parts: string[] = [];
    if (open.length === 0) parts = SESSION_DATA;
    else if (wanted && transcript && !open.includes(wanted.sessionId) && !open.includes("unknown")) {
      const { sessionId } = wanted;
      const project = path.relative(from, path.dirname(transcript));
      parts = [
        ...["file-history", "session-env", "tasks"].map((name) => path.join(name, sessionId)),
        path.join(project, sessionId),
        path.join(project, `${sessionId}.jsonl`),
      ];
    }
    if (parts.length === 0 || !keepAsLong(from, to)) continue;
    let whole = open.length === 0;
    const move = () => {
      if (!whole) moveTogether(from, to, parts);
      else for (const part of parts) if (!moveInto(path.join(from, part), path.join(to, part))) whole = false;
    };
    const sync = claudeSessionSyncSink();
    if (sync) sync.moveSessions({ from, to, move, ...(whole || !wanted ? {} : { sessionId: wanted.sessionId }) });
    else move();
    if (whole) emptied.add(from);
  }
};