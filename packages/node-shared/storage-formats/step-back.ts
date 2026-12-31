import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { MAIN_MEMORY_RELATIVE_PATH, RULES_MEMORY_RELATIVE_PATH } from "../memory/memory-layout.js";
import {
  foldLegacyRules,
  generateRulesCompat,
  isRulesCompatCopy,
  MEMORY_LAYOUT_BACKUP_DIR,
  memoryLayoutOf,
} from "../memory/memory-layout-2.js";
import { holdsPackedEntries, readsEntryImages, unpackEntries } from "../storage/entry-images.js";
import { compactCopyStarted, dropCompactCopy } from "../storage/compact-copy.js";
import { getDesktopDatabasePath } from "../storage/database-init.js";
import { SqliteConnection } from "../storage/shared.js";
import {
  ENTRY_IMAGES_FORMAT,
  MEMORY_LAYOUT_FORMAT,
  PI_SQLITE_FORMAT,
  readsCompactCopy,
  readsUpTo,
  RELABEL_COMPAT,
  TASK_RELABEL_COMPAT,
  type StorageFormatsManifest,
} from "./formats.js";

/**
 * Stepping data back for an older reader: what a move of the checkout to an older tree (an Undo, an older draft, a
 * take-back) runs before HEAD moves, so the version it lands on opens the data on disk. Only lossless steps are taken:
 *
 * - A Pi document kind whose newer versions only add what older readers ignore (RELABEL_COMPAT, today pi.live 4→3):
 *   its revisions are relabelled with the version the target reads. A newer build reads the older label as it is.
 * - The same for a Pi task kind (TASK_RELABEL_COMPAT, today pi.tool 5→4): its task records are relabelled.
 * - Entries whose images are kept apart (storage/entry-images.ts) for a target that reads only plain ones: every entry
 *   is written back as Pi wrote it.
 * - Memory layout 2 for a target that reads layout 1: rules.md, which layout-1 versions read for the standing rules,
 *   is written as main.md's compatibility copy (generateRulesCompat). main.md stays the source; once no version that
 *   may be returned to needs it, a newer build folds what an older one changed in rules.md back into main.md
 *   (foldRulesCompat) and removes it.
 * - A compact copy of the app database is thrown away for a target that doesn't know of them, a half-written one too: the
 *   runtime that still runs may have one in the making, and its writer drops it once the changes are no longer noted.
 *
 * Anything else the target can't read (a Pi schema newer than it reads, a document kind with no lossless step) can't
 * be stepped back: the move is refused instead (app-source). The conversation stores are `<data>/agent/*.sqlite`.
 */

export type StoreFormats = { schema: number | undefined; documents: Record<string, number> };

const plainKind = (kind: string): string => {
  if (!kind.startsWith('"')) return kind;
  try {
    return String(JSON.parse(kind));
  } catch {
    return kind;
  }
};

/**
 * A store nothing has open has no `-shm` beside it, and macOS's SQLite can't open a WAL database read-only without one
 * (SQLITE_CANTOPEN at the first query).
 */
const openToRead = (file: string): Database => {
  const database = new Database(file, { readonly: true, create: false });
  try {
    database.query("SELECT 1 FROM sqlite_master LIMIT 1").get();
    return database;
  } catch {
    database.close();
    return new Database(file, { readwrite: true, create: false });
  }
};

/** The store's Pi schema and, per document kind, the newest version a live document of that kind is stored at. */
export const readStoreFormats = (file: string): StoreFormats | undefined => {
  let database: Database;
  try {
    database = openToRead(file);
  } catch {
    return undefined;
  }
  try {
    const hasTable = (name: string) =>
      database.query<{ name: string }, [string]>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== null;
    if (!hasTable("durable_schema")) return { schema: undefined, documents: {} };
    const schema = database.query<{ version: number }, []>("SELECT version FROM durable_schema WHERE singleton = 1").get()?.version;
    const documents: Record<string, number> = {};
    if (hasTable("documents") && hasTable("document_revisions")) {
      const rows = database
        .query<{ kind: string; version: number | null }, []>(
          `SELECT d.kind AS kind, max((SELECT r.version FROM document_revisions r WHERE r.document_id = d.id ORDER BY r.seq DESC LIMIT 1)) AS version
           FROM documents d WHERE d.retired_at IS NULL GROUP BY d.kind`,
        )
        .all();
      for (const row of rows) {
        if (typeof row.version !== "number") continue;
        const kind = plainKind(row.kind);
        documents[kind] = Math.max(documents[kind] ?? 0, row.version);
      }
    }
    return { schema, documents };
  } catch {
    return undefined;
  } finally {
    database.close();
  }
};

/**
 * Per task kind with a lossless step back (TASK_RELABEL_COMPAT), the newest version a live task of that kind is stored
 * at. Terminal tasks don't count: Pi never resolves one against its definition again.
 */
export const readStoreTaskVersions = (file: string): Record<string, number> => {
  const kinds = Object.keys(TASK_RELABEL_COMPAT);
  if (kinds.length === 0) return {};
  let database: Database;
  try {
    database = openToRead(file);
  } catch {
    return {};
  }
  try {
    const table = database.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'tasks'").get();
    if (!table) return {};
    const out: Record<string, number> = {};
    for (const kind of kinds) {
      const row = database
        .query<{ version: number | null }, [string, string]>(
          "SELECT max(json_extract(record, '$.version')) AS version FROM tasks WHERE status <> 'terminal' AND (kind = ?1 OR kind = ?2)",
        )
        .get(kind, JSON.stringify(kind));
      if (typeof row?.version === "number") out[kind] = row.version;
    }
    return out;
  } catch {
    return {};
  } finally {
    database.close();
  }
};

const NO_DATABASE = new Set(["SQLITE_NOTADB", "SQLITE_CORRUPT"]);

const holdsPacked = (file: string): boolean => {
  const database = openToRead(file);
  try {
    return holdsPackedEntries(database);
  } finally {
    database.close();
  }
};

/** Whether anything in the store has to change for the target. */
export const hasStoreSteps = (store: StoreStepBack): boolean => store.relabel.length > 0 || store.relabelTasks.length > 0 || store.unpackImages;

export type StoreStepBack = {
  file: string;
  relabel: { kind: string; from: number; to: number }[];
  /** Task kinds whose records are relabelled (TASK_RELABEL_COMPAT). */
  relabelTasks: { kind: string; from: number; to: number }[];
  /** Entries with their images kept apart, for a target that reads only plain ones. */
  unpackImages: boolean;
  refused: string[];
};

/** What `reader` can't read in one store, and the relabels that make it readable (or why it can't be). */
export const planStoreStepBack = (file: string, reader: StorageFormatsManifest): StoreStepBack => {
  const out: StoreStepBack = { file, relabel: [], relabelTasks: [], unpackImages: false, refused: [] };
  if (!readsEntryImages(reader)) {
    try {
      out.unpackImages = holdsPacked(file);
    } catch (error) {
      // A file that is no database is none for the older version either. One that only can't be looked at now may hold
      // packed entries, which that version would show as they are.
      if (!NO_DATABASE.has((error as { code?: string }).code ?? "")) out.refused.push(`${ENTRY_IMAGES_FORMAT} (${String(error)})`);
      return out;
    }
  }
  const formats = readStoreFormats(file);
  if (!formats) return out;
  for (const [kind, version] of Object.entries(readStoreTaskVersions(file))) {
    const reads = readsUpTo(reader, "tasks", kind);
    if (reads === undefined || version <= reads) continue;
    if (reads >= TASK_RELABEL_COMPAT[kind]!.oldest) out.relabelTasks.push({ kind, from: version, to: reads });
    else out.refused.push(`${kind}@${version}>${reads}`);
  }
  const schemaReads = readsUpTo(reader, "stores", PI_SQLITE_FORMAT);
  if (formats.schema !== undefined && schemaReads !== undefined && formats.schema > schemaReads) {
    out.refused.push(`${PI_SQLITE_FORMAT}@${formats.schema}>${schemaReads}`);
  }
  for (const [kind, version] of Object.entries(formats.documents)) {
    const reads = readsUpTo(reader, "documents", kind);
    if (reads === undefined || version <= reads) continue;
    const compat = RELABEL_COMPAT[kind];
    if (compat && reads >= compat.oldest) out.relabel.push({ kind, from: version, to: reads });
    else out.refused.push(`${kind}@${version}>${reads}`);
  }
  return out;
};

/**
 * Relabels every revision (live or not: an old reader may load any) of the planned document kinds and every record of
 * the planned task kinds' live tasks in one transaction; a writer holding the store just waits its turn. Returns how many changed.
 */
export const applyStoreStepBack = async (plan: StoreStepBack): Promise<number> => {
  if (!hasStoreSteps(plan)) return 0;
  const database = new Database(plan.file, { readwrite: true, create: false });
  try {
    database.exec("PRAGMA busy_timeout = 10000");
    let changed = 0;
    if (plan.unpackImages) {
      // A compact copy waiting for the next start (store-compact.ts) is packed, and the older version wouldn't clear it away.
      for (const copy of ["compact", "compacting", "compact-taking"]) await rm(`${plan.file}.${copy}`, { force: true });
      await unpackEntries(database);
    }
    database.transaction(() => {
      for (const step of plan.relabel) {
        changed += database
          .query(
            "UPDATE document_revisions SET version = ?1 WHERE version > ?1 AND document_id IN (SELECT id FROM documents WHERE kind = ?2 OR kind = ?3)",
          )
          .run(step.to, step.kind, JSON.stringify(step.kind)).changes;
      }
      for (const step of plan.relabelTasks) {
        changed += database
          .query(
            "UPDATE tasks SET record = json_set(record, '$.version', ?1) WHERE status <> 'terminal' AND json_extract(record, '$.version') > ?1 AND (kind = ?2 OR kind = ?3)",
          )
          .run(step.to, step.kind, JSON.stringify(step.kind)).changes;
      }
    }).immediate();
    return changed;
  } finally {
    database.close();
  }
};

/** The conversation stores in a data dir. */
export const conversationStores = async (dataDir: string): Promise<string[]> => {
  const dir = path.join(dataDir, "agent");
  const names = await readdir(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [] as string[];
    throw error;
  });
  return names.filter((name) => name.endsWith(".sqlite")).map((name) => path.join(dir, name));
};

const RULES_COMPAT_LAST = "rules-compat-generated.md";

export type MemoryStepBack = "none" | "compat";

/** Whether the memory needs its layout-1 copy for `reader`. */
export const planMemoryStepBack = async (dataDir: string, reader: StorageFormatsManifest): Promise<MemoryStepBack> => {
  const reads = readsUpTo(reader, "stores", MEMORY_LAYOUT_FORMAT);
  if (reads === undefined || reads >= 2) return "none";
  const main = await readFile(path.join(dataDir, ...MAIN_MEMORY_RELATIVE_PATH.split("/")), "utf8").catch(() => null);
  return memoryLayoutOf(main) === 2 ? "compat" : "none";
};

/** Writes rules.md as main.md's compatibility copy for a layout-1 reader (an older one's edits to it folded in first). */
export const writeRulesCompat = async (dataDir: string): Promise<"written" | "kept"> => {
  const mainFile = path.join(dataDir, ...MAIN_MEMORY_RELATIVE_PATH.split("/"));
  const rulesFile = path.join(dataDir, ...RULES_MEMORY_RELATIVE_PATH.split("/"));
  const lastFile = path.join(dataDir, ...MEMORY_LAYOUT_BACKUP_DIR.split("/"), RULES_COMPAT_LAST);
  const main = await readFile(mainFile, "utf8");
  const rules = await readFile(rulesFile, "utf8").catch(() => null);
  const fold = foldLegacyRules({ main, rules, lastGenerated: await readFile(lastFile, "utf8").catch(() => null) });
  if (fold.changed) await writeFile(mainFile, fold.main);
  await mkdir(path.dirname(lastFile), { recursive: true });
  await writeFile(lastFile, fold.rules);
  if (rules === fold.rules) return "kept";
  await writeFile(rulesFile, fold.rules);
  return "written";
};

/**
 * A newer build that no version it may return to needs rules.md for: what an older version changed in the
 * compatibility copy goes into main.md, and the copy goes. Returns what was folded, or null when there was no copy.
 */
export const foldRulesCompat = async (dataDir: string): Promise<{ added: number; removed: number } | null> => {
  const mainFile = path.join(dataDir, ...MAIN_MEMORY_RELATIVE_PATH.split("/"));
  const rulesFile = path.join(dataDir, ...RULES_MEMORY_RELATIVE_PATH.split("/"));
  const lastFile = path.join(dataDir, ...MEMORY_LAYOUT_BACKUP_DIR.split("/"), RULES_COMPAT_LAST);
  const main = await readFile(mainFile, "utf8").catch(() => null);
  const rules = await readFile(rulesFile, "utf8").catch(() => null);
  if (main === null || rules === null || memoryLayoutOf(main) !== 2 || !isRulesCompatCopy(rules)) return null;
  const fold = foldLegacyRules({ main, rules, lastGenerated: await readFile(lastFile, "utf8").catch(() => null) });
  if (fold.changed) await writeFile(mainFile, fold.main);
  await rm(rulesFile, { force: true });
  await rm(lastFile, { force: true });
  return { added: fold.added.length, removed: fold.removed.length };
};

export type StepBackPlan = { stores: StoreStepBack[]; memory: MemoryStepBack; compactCopy: boolean; refused: string[] };

export const needsStepBack = (plan: StepBackPlan): boolean => plan.stores.length > 0 || plan.memory !== "none" || plan.compactCopy;

/** What a move to a tree reading `reader` needs done to the data first; `refused` non-empty = it can't be. */
export const planStepBack = async (dataDir: string, reader: StorageFormatsManifest): Promise<StepBackPlan> => {
  const stores = (await conversationStores(dataDir)).map((file) => planStoreStepBack(file, reader));
  const refused = [...new Set(stores.flatMap((store) => store.refused.map((why) => `${why} (${path.basename(store.file)})`)))];
  return {
    stores: stores.filter(hasStoreSteps),
    memory: await planMemoryStepBack(dataDir, reader),
    compactCopy: !readsCompactCopy(reader) && existsSync(getDesktopDatabasePath(dataDir)),
    refused,
  };
};

/**
 * A store must either finish enabling its writer before the updater lists the stores, or open
 * plain until the older reader is selected. The empty SQLite file holds no state: shared while
 * opening, exclusive from before discovery through the slot/checkout change, released on crash.
 */
const packingLock = (directory: string) => new Database(path.join(directory, ".image-packing-lock"), { create: true });

export const tryImageWriter = (file: string): Database | undefined => {
  let lock: Database | undefined;
  try {
    lock = packingLock(path.dirname(file));
    lock.exec("PRAGMA busy_timeout = 0; BEGIN; SELECT count(*) FROM sqlite_schema");
    return lock;
  } catch {
    lock?.close();
    return undefined; // An update or an unwritable directory: opening plain is always safe.
  }
};

/** The caller keeps the returned lock until the move is complete, even when there were no stores yet. */
export const prepareStepBack = async (
  dataDir: string,
  reader: StorageFormatsManifest,
  prepare: (plan: StepBackPlan) => Promise<void>,
): Promise<Database | undefined> => {
  let lock: Database | undefined;
  try {
    if (!readsEntryImages(reader)) {
      const directory = path.join(dataDir, "agent");
      await mkdir(directory, { recursive: true });
      lock = packingLock(directory);
      lock.exec("PRAGMA busy_timeout = 0");
      const deadline = performance.now() + 10_000;
      for (;;) {
        try {
          lock.exec("BEGIN EXCLUSIVE");
          break;
        } catch (error) {
          if ((error as { code?: string }).code !== "SQLITE_BUSY" || performance.now() >= deadline) throw error;
          await Bun.sleep(25);
        }
      }
    }
    await prepare(await planStepBack(dataDir, reader));
    return lock;
  } catch (error) {
    lock?.close();
    throw error;
  }
};
const giveUpCompactCopy = (file: string): void => {
  const database = new Database(file, { readwrite: true, create: false });
  try {
    database.exec("PRAGMA busy_timeout = 10000");
    database.transaction(() => dropCompactCopy(new SqliteConnection(database))).immediate();
  } catch (error) {
    // Busy or broken: only a copy that is there is a reason not to go back.
    if (compactCopyStarted(file)) throw error;
  } finally {
    database.close();
  }
};

/** Takes the steps of a plan with nothing refused; returns what changed. */
export const applyStepBack = async (dataDir: string, plan: StepBackPlan): Promise<{ stores: number; revisions: number; memory: "written" | "kept" | "none" }> => {
  let revisions = 0;
  for (const store of plan.stores) revisions += await applyStoreStepBack(store);
  const memory = plan.memory === "compat" ? await writeRulesCompat(dataDir) : "none";
  if (plan.compactCopy) giveUpCompactCopy(getDesktopDatabasePath(dataDir));
  return { stores: plan.stores.length, revisions, memory };
};

const storeSteps = (store: StoreStepBack) => [
  ...[...store.relabel, ...store.relabelTasks].map((s) => `${s.kind}@${s.from}→${s.to}`),
  ...(store.unpackImages ? ["images back into entries"] : []),
];

export const describeStepBack = (plan: StepBackPlan): string =>
  [
    ...[...new Set(plan.stores.flatMap(storeSteps))].map(
      (step) => `${step} in ${plan.stores.filter((store) => storeSteps(store).includes(step)).length} store(s)`,
    ),
    ...(plan.memory === "compat" ? ["memory: rules.md for layout 1"] : []),
    ...(plan.compactCopy ? ["any compact copy dropped"] : []),
  ].join(", ") || "nothing";