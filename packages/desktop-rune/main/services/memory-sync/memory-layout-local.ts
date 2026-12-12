import { promises as fs } from "node:fs";
import path from "node:path";

import { isSyncedMemoryPath, MEMORY_FILE_MAX_CHARS } from "@stella/node-shared/memory/memory-client.js";
import { memoryFileSha, writeMemoryFileCas } from "@stella/node-shared/memory/memory-file-cas.js";
import {
  MAIN_MEMORY_INJECTED_MAX_CHARS,
  MAIN_MEMORY_RELATIVE_PATH,
  MEMORIES_DIR,
} from "@stella/node-shared/memory/memory-layout.js";
import {
  MEMORY_LAYOUT_BACKUP_DIR,
  memoryLayoutOf,
  migrateMemoryLayout,
} from "@stella/node-shared/memory/memory-layout-2.js";
import { MEMORY_LAYOUT_FORMAT } from "@stella/node-shared/storage-formats/formats.js";
import { allowedVersion, describeProbation, readProbation } from "@stella/node-shared/storage-formats/probation.js";
import { foldRulesCompat, writeRulesCompat } from "@stella/node-shared/storage-formats/step-back.js";

const LOCK_FILE = ".layout-migration.lock";
const JOURNAL_FILE = ".layout-migration.json";
const MAX_WALK_ENTRIES = 5_000;

type Journal = { backup: string; sources: Record<string, string | null> };

export type LocalLayoutOutcome =
  | { status: "current" | "busy" }
  | { status: "held"; detail: string }
  | { status: "folded"; added: number; removed: number }
  | { status: "migrated" | "recovered"; backup: string; writes: number; deletes: number; moved: string[] };

const errorCode = (error: unknown): string | undefined =>
  error && typeof error === "object" && "code" in error ? String((error as { code: unknown }).code) : undefined;

const readText = async (file: string): Promise<string | null> => {
  try {
    return await fs.readFile(file, "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  }
};

/** memories/**.md under `root` (dotfiles skipped), keyed "memories/<relative>". */
const readMemoryTree = async (root: string): Promise<Record<string, string>> => {
  const files: Record<string, string> = {};
  let visited = 0;
  const walk = async (relativeDir: string): Promise<void> => {
    let entries;
    try {
      entries = await fs.readdir(path.join(root, ...relativeDir.split("/")), { withFileTypes: true });
    } catch (error) {
      if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") return;
      throw error;
    }
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      visited += 1;
      if (visited > MAX_WALK_ENTRIES) throw new Error("memories/ holds more entries than the layout update handles.");
      if (entry.name.startsWith(".")) continue;
      const relative = `${relativeDir}/${entry.name}`;
      if (entry.isDirectory()) await walk(relative);
      else if (entry.isFile() && isSyncedMemoryPath(relative)) {
        const text = await readText(path.join(root, ...relative.split("/")));
        if (text !== null) files[relative] = text;
      }
    }
  };
  await walk(MEMORIES_DIR);
  return files;
};

const stamp = (now: Date): string => now.toISOString().replace(/[:.]/gu, "-");

/** Copies this computer's memory files to ~/.stella/backups/memory-layout-2/<time>/memories/. Null when there are none. */
export const backupLocalMemories = async (stellaDataDir: string, now = new Date()): Promise<string | null> => {
  const files = await readMemoryTree(stellaDataDir);
  if (!Object.keys(files).length) return null;
  const dir = path.join(stellaDataDir, ...MEMORY_LAYOUT_BACKUP_DIR.split("/"), stamp(now));
  for (const [relative, text] of Object.entries(files)) {
    const file = path.join(dir, ...relative.split("/"));
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, text, { flag: "wx", mode: 0o600 });
  }
  return dir;
};

export const hasLayoutBackup = async (stellaDataDir: string): Promise<boolean> =>
  (await fs.readdir(path.join(stellaDataDir, ...MEMORY_LAYOUT_BACKUP_DIR.split("/"))).catch(() => [])).some(
    (name) => !name.startsWith("."),
  );

export const eraseLayoutBackups = async (stellaDataDir: string): Promise<void> => {
  await fs.rm(path.join(stellaDataDir, ...MEMORY_LAYOUT_BACKUP_DIR.split("/")), { recursive: true, force: true });
};

const processAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) === "EPERM";
  }
};

const takeLock = async (memories: string): Promise<boolean> => {
  const lock = path.join(memories, LOCK_FILE);
  await fs.mkdir(memories, { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await fs.writeFile(lock, `${process.pid}\n`, { flag: "wx" });
      return true;
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
      const holder = Number.parseInt((await readText(lock)) ?? "", 10);
      if (Number.isFinite(holder) && holder !== process.pid && processAlive(holder)) return false;
      await fs.rm(lock, { force: true });
    }
  }
  return false;
};

const apply = async (
  stellaDataDir: string,
  sources: Record<string, string>,
): Promise<{ writes: number; deletes: number; moved: string[] }> => {
  const migration = migrateMemoryLayout(sources, {
    rules: "delete",
    limits: { mainChars: MAIN_MEMORY_INJECTED_MAX_CHARS, fileChars: MEMORY_FILE_MAX_CHARS },
  });
  if (!migration) return { writes: 0, deletes: 0, moved: [] };
  const moved: string[] = [];
  const encoder = new TextEncoder();
  const ordered = Object.entries(migration.writes).sort(([left], [right]) =>
    left === MAIN_MEMORY_RELATIVE_PATH ? 1 : right === MAIN_MEMORY_RELATIVE_PATH ? -1 : left.localeCompare(right),
  );
  for (const [relative, text] of ordered) {
    const file = path.join(stellaDataDir, ...relative.split("/"));
    const bytes = encoder.encode(text);
    const current = await fs.readFile(file).catch(() => null);
    const currentSha = current === null ? null : memoryFileSha(current);
    if (currentSha === memoryFileSha(bytes)) continue;
    const source = sources[relative];
    const sourceSha = source === undefined ? null : memoryFileSha(encoder.encode(source));
    if (currentSha !== sourceSha) {
      moved.push(relative);
      continue;
    }
    const outcome = await writeMemoryFileCas(file, bytes, sourceSha, null);
    if (outcome.status === "moved") moved.push(relative);
  }
  for (const relative of migration.deletes) {
    const file = path.join(stellaDataDir, ...relative.split("/"));
    const current = await fs.readFile(file).catch(() => null);
    if (current === null) continue;
    const source = sources[relative];
    if (source === undefined || memoryFileSha(current) !== memoryFileSha(encoder.encode(source))) {
      moved.push(relative);
      continue;
    }
    await fs.rm(file, { force: true });
  }
  return { writes: ordered.length, deletes: migration.deletes.length, moved };
};

/**
 * Why the move to layout 2 waits (or its rules.md compatibility copy stays), or null when it may run: while a rollback
 * target (probation.ts: the launcher's known-good, app-source's runtime-started) reads only layout 1
 * (storage probation), moving would leave that version without rules.md, so the move waits until the target reads
 * layout 2 (the memory-sync service watches the ref and runs it then).
 */
export const layoutMoveHeld = async (): Promise<string | null> => {
  const state = await readProbation();
  return allowedVersion(state, "stores", MEMORY_LAYOUT_FORMAT)?.held ? describeProbation(state) : null;
};

/**
 * Moves a signed-out computer's memory to layout 2: lock, back up memories/ to ~/.stella/backups/memory-layout-2/,
 * journal the source, apply, then drop the journal. A journal left by an interrupted run is finished from its
 * backup (the migration is deterministic). A file someone changed meanwhile is left as it is and reported.
 */
export const migrateLocalMemoryLayout = async (
  stellaDataDir: string,
  options: { compat?: boolean } = {},
): Promise<LocalLayoutOutcome> => {
  const memories = path.join(stellaDataDir, MEMORIES_DIR);
  const journalFile = path.join(memories, JOURNAL_FILE);
  const pending = await readText(journalFile);
  if (pending === null && memoryLayoutOf(await readText(path.join(memories, "main.md"))) === 2) {
    // Signed out, the rules.md compatibility copy is this computer's own: kept while a version this checkout may go
    // back to reads layout 1 (an Undo wrote it, or a forward update after one), folded back into main.md after.
    if (!options.compat) return { status: "current" };
    const held = await layoutMoveHeld();
    if (held) {
      await writeRulesCompat(stellaDataDir);
      return { status: "held", detail: held };
    }
    const folded = await foldRulesCompat(stellaDataDir);
    return folded ? { status: "folded", ...folded } : { status: "current" };
  }
  if (pending === null) {
    const held = await layoutMoveHeld();
    if (held) return { status: "held", detail: held };
  }
  if (!(await takeLock(memories))) return { status: "busy" };
  try {
    const journalText = await readText(journalFile);
    if (journalText !== null) {
      const journal = JSON.parse(journalText) as Journal;
      const sources = await readMemoryTree(journal.backup);
      const result = await apply(stellaDataDir, sources);
      await fs.rm(journalFile, { force: true });
      return { status: "recovered", backup: journal.backup, ...result };
    }
    const sources = await readMemoryTree(stellaDataDir);
    if (memoryLayoutOf(sources[MAIN_MEMORY_RELATIVE_PATH]) === 2) return { status: "current" };
    const migration = migrateMemoryLayout(sources, {
      rules: "delete",
      limits: { mainChars: MAIN_MEMORY_INJECTED_MAX_CHARS, fileChars: MEMORY_FILE_MAX_CHARS },
    });
    if (!migration) return { status: "current" };
    const backup = await backupLocalMemories(stellaDataDir);
    if (!backup) return { status: "current" };
    const journal: Journal = {
      backup,
      sources: Object.fromEntries(
        [...Object.keys(migration.writes), ...migration.deletes].map((relative) => [
          relative,
          sources[relative] === undefined ? null : memoryFileSha(new TextEncoder().encode(sources[relative])),
        ]),
      ),
    };
    await fs.writeFile(journalFile, `${JSON.stringify(journal, null, 2)}\n`, { mode: 0o600 });
    const result = await apply(stellaDataDir, sources);
    await fs.rm(journalFile, { force: true });
    return { status: "migrated", backup, ...result };
  } finally {
    await fs.rm(path.join(memories, LOCK_FILE), { force: true }).catch(() => undefined);
  }
};