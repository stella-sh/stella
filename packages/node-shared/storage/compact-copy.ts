import { chmodSync, closeSync, existsSync, fsyncSync, ftruncate, openSync, readSync, renameSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { REWRITE_AFTER_ERASE } from "./erase-rewrite.js";
import type { SqliteDatabase, SqliteStatement } from "./shared.js";

/**
 * Gives stella.sqlite's empty pages back to the disk while a window stays open. Only a VACUUM shrinks the file, and it
 * holds up every chat for as long as the file is large. So a compact copy is written beside it while everything goes on
 * (`VACUUM INTO` only reads), and just before a runtime next starts, when the window alone has the file open, the window
 * lets go of it, the copy gets what changed since and takes the file's place.
 *
 * What changed is known because the database notes it: from just before the copy, triggers on every table write each
 * changed row's place to `compact_changes`, in the change's own transaction and whichever process made it. The copy is
 * thrown away, and the file stays as it is, whenever that can't be the whole truth: a table was added, altered or built
 * anew, a trigger is gone, or the rows don't add up.
 *
 * An erase throws the copy away too, in its own transaction (`dropCompactCopy`): erased words must not live on in it.
 */
const CHANGES = "compact_changes";
const APPLIED = "compact_applied";
const TRIGGERS = "compact_changes_";
/** SQLite keeps these itself, with no triggers: taken over whole. */
const OWN_TABLES = new Set(["sqlite_sequence", "sqlite_stat1", "sqlite_stat4"]);
/** More than this at once would make a start wait: the copy is brought up to date before (`catchUpCompactCopy`), or goes. */
const MAX_LEFT_AT_START = 5_000;

export const FREELIST_RECLAIMED = "maintenance.freelist_reclaim_v1";

export type OpenDatabase = (file: string) => SqliteDatabase;

const copyOf = (file: string) => `${file}.compact`;
const partialOf = (file: string) => `${file}.compacting`;
/** What the copy is called from the moment it is taken: one left behind is half changed, and is only ever deleted. */
const takingOf = (file: string) => `${file}.compact-taking`;
const removeCopy = (file: string) => {
  for (const name of [copyOf(file), partialOf(file), takingOf(file)]) {
    for (const suffix of ["", "-journal", "-wal", "-shm"]) {
      try {
        rmSync(`${name}${suffix}`, { force: true });
      } catch {
        // Windows doesn't delete a file that is open: whoever writes it sees that the changes are no longer noted, and does.
      }
    }
  }
};

export const compactCopyWaits = (file: string): boolean => existsSync(copyOf(file));
/** Or one is being written, or was left half done. */
export const compactCopyStarted = (file: string): boolean => [copyOf(file), partialOf(file), takingOf(file)].some((name) => existsSync(name));

const name = (value: string) => `"${value.replaceAll('"', '""')}"`;
const text = (value: string) => `'${value.replaceAll("'", "''")}'`;
/** Bun keeps a closed database open, and its locks held, for as long as a statement of it is around. */
const using = <T>(db: SqliteDatabase, sql: string, work: (statement: SqliteStatement) => T): T => {
  const statement = db.prepare(sql) as SqliteStatement & { finalize?(): void };
  try {
    return work(statement);
  } finally {
    statement.finalize?.();
  }
};
const rows = <T>(db: SqliteDatabase, sql: string): T[] => using(db, sql, (statement) => statement.all() as T[]);
const value = <T>(db: SqliteDatabase, sql: string): T | undefined =>
  using(db, sql, (statement) => {
    const row = statement.get() as Record<string, T> | null | undefined;
    return row ? Object.values(row)[0] : undefined;
  });
const inTransaction = <T>(db: SqliteDatabase, begin: string, work: () => T): T => {
  db.exec(begin);
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {}
    throw error;
  }
};

type Table = { name: string; columns: string[]; rowid: boolean; numbered: boolean; key: string[]; unique: string[][] };

/** Full-text indexes. Nothing writes to one any more, but an older install still has them. */
const indexesOf = (db: SqliteDatabase, schema: string): string[] =>
  rows<{ name: string; sql: string }>(db, `SELECT name, sql FROM ${schema}.sqlite_master WHERE type = 'table' ORDER BY name`)
    .filter((table) => /^\s*CREATE\s+VIRTUAL/i.test(table.sql))
    .map((table) => table.name);

/**
 * Nothing is noted in the tables such an index keeps its rows in: a trigger there crashes SQLite's FTS5 as it writes. But
 * every write to one gives it a new structure record (id 10), so a copy is only used while that is the same.
 */
const sameIndexes = (db: SqliteDatabase): boolean =>
  indexesOf(db, "live").every((index) => {
    const state = (schema: string) => value(db, `SELECT group_concat(id || ':' || hex(block)) FROM (SELECT id, block FROM ${schema}.${name(`${index}_data`)} WHERE id IN (1, 10) ORDER BY id)`);
    return state("main") === state("live");
  });

/** Every table whose changes are noted. */
const tablesOf = (db: SqliteDatabase, schema = "main"): Table[] => {
  const indexes = indexesOf(db, schema).map((index) => `${index}_`);
  return rows<{ name: string; sql: string }>(db, `SELECT name, sql FROM ${schema}.sqlite_master WHERE type = 'table' ORDER BY name`)
    .filter((table) => !OWN_TABLES.has(table.name) && !indexes.some((index) => table.name.startsWith(index)) && table.name !== CHANGES && table.name !== APPLIED && !/^\s*CREATE\s+VIRTUAL/i.test(table.sql))
    .map((table) => {
      const columns = rows<{ name: string; type: string; pk: number; hidden: number }>(
        db,
        `SELECT name, type, pk, hidden FROM ${schema}.pragma_table_xinfo(${text(table.name)}) ORDER BY cid`,
      ).filter((column) => column.hidden === 0);
      const key = columns.filter((column) => column.pk > 0);
      const rowid = !/WITHOUT\s+ROWID/i.test(table.sql.slice(table.sql.lastIndexOf(")")));
      const unique = rows<{ name: string }>(db, `SELECT name FROM ${schema}.pragma_index_list(${text(table.name)}) WHERE "unique" = 1 ORDER BY name`)
        .map((index) => rows<{ name: string | null }>(db, `SELECT name FROM ${schema}.pragma_index_info(${text(index.name)}) ORDER BY seqno`).map((column) => column.name))
        .filter((names): names is string[] => names.every((column) => column !== null));
      return {
        name: table.name,
        columns: columns.map((column) => column.name),
        rowid,
        numbered: rowid && key.length === 1 && key[0]!.type.toUpperCase() === "INTEGER",
        key: key.map((column) => column.name),
        unique,
      };
    });
};

/** A row's place: its rowid (`VACUUM INTO` keeps those), or in a table without them what finds it. */
const placeOf = (table: Table, row: "new" | "old") =>
  table.rowid ? `${row}.rowid` : table.key.map((column) => `${text(`${name(column)} = `)} || quote(${row}.${name(column)})`).join(" || ' AND ' || ");

const triggersOf = (tables: Table[]): string[] =>
  tables.flatMap((table, index) => {
    const note = (select: string) => `INSERT INTO ${CHANGES} (tbl, place) ${select};`;
    const put = (row: "new" | "old") => note(`VALUES (${text(table.name)}, ${placeOf(table, row)})`);
    const trigger = (when: string, id: string, body: string[]) =>
      `CREATE TRIGGER ${TRIGGERS}${index}_${id} ${when} ON ${name(table.name)} BEGIN ${body.join(" ")} END`;
    // INSERT OR REPLACE takes out other rows that are in its way, and no trigger hears of those.
    const inTheWay = table.rowid
      ? table.unique.map((columns) =>
          note(`SELECT ${text(table.name)}, rowid FROM ${name(table.name)} WHERE ${columns.map((column) => `${name(column)} = new.${name(column)}`).join(" AND ")}`),
        )
      : [];
    const uniqueColumns = [...new Set(table.unique.flat())];
    return [
      trigger("AFTER INSERT", "insert", [put("new")]),
      trigger("AFTER DELETE", "delete", [put("old")]),
      trigger("AFTER UPDATE", "update", [
        put("new"),
        note(`SELECT ${text(table.name)}, ${placeOf(table, "old")} WHERE ${placeOf(table, "old")} IS NOT ${placeOf(table, "new")}`),
      ]),
      ...(inTheWay.length > 0
        ? [
            trigger("BEFORE INSERT", "before_insert", inTheWay),
            trigger(`BEFORE UPDATE OF ${uniqueColumns.map(name).join(", ")}`, "before_update", inTheWay),
          ]
        : []),
    ];
  });

const notedTriggers = (db: SqliteDatabase, schema: string) =>
  rows<{ name: string; sql: string }>(db, `SELECT name, sql FROM ${schema}.sqlite_master WHERE type = 'trigger' AND substr(name, 1, ${TRIGGERS.length}) = ${text(TRIGGERS)}`);
const notes = (db: SqliteDatabase, schema = "main") => value(db, `SELECT 1 FROM ${schema}.sqlite_master WHERE type = 'table' AND name = '${CHANGES}'`) !== undefined;

const stopNoting = (db: SqliteDatabase): void => {
  for (const trigger of notedTriggers(db, "main")) db.exec(`DROP TRIGGER ${name(trigger.name)}`);
  db.exec(`DROP TABLE IF EXISTS main.${CHANGES}`);
};

const fileOf = (db: SqliteDatabase): string => value<string>(db, "SELECT file FROM pragma_database_list WHERE name = 'main'") ?? "";

/** Inside a write transaction, or as one of its own: no copy of this database is used or left, and none being written is. */
export const dropCompactCopy = (db: SqliteDatabase): void => {
  if (notes(db)) stopNoting(db);
  const file = fileOf(db);
  if (file) removeCopy(file);
};

/** How many changes wait to go into the copy; undefined without one. */
export const compactCopyBehind = (db: SqliteDatabase, file: string): number | undefined => {
  const noted = notes(db);
  const waits = compactCopyWaits(file);
  if (!noted && !waits) {
    // Windows kept it through an erase, being open in the process that wrote it.
    if (existsSync(partialOf(file)) || existsSync(takingOf(file))) removeCopy(file);
    return undefined;
  }
  if (noted && waits) return value<number>(db, `SELECT count(*) FROM ${CHANGES}`) ?? 0;
  // Half of it, after a stop at a bad moment or an erase.
  inTransaction(db, "BEGIN IMMEDIATE", () => dropCompactCopy(db));
  return undefined;
};

const schemaOf = (db: SqliteDatabase, schema: string) =>
  JSON.stringify(
    rows<{ sql: string }>(
      db,
      `SELECT type, name, sql FROM ${schema}.sqlite_master WHERE type <> 'trigger' AND name NOT IN ('${CHANGES}', '${APPLIED}') AND name NOT LIKE 'sqlite_%' ORDER BY type, name`,
    ),
  );

const openCopy = (open: OpenDatabase, copy: string, file: string, waitMs = 2_000): SqliteDatabase => {
  const db = open(copy);
  try {
    db.exec(`PRAGMA busy_timeout = ${waitMs}`);
    db.exec("PRAGMA journal_mode = DELETE");
    db.exec("PRAGMA synchronous = FULL");
    db.exec("PRAGMA foreign_keys = OFF");
    // A row that has gone leaves nothing in the copy either.
    db.exec("PRAGMA secure_delete = ON");
    db.exec(`ATTACH ${text(file)} AS live`);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
};

/** Inside a transaction: the copy as the live database is now, or false when it can't be told. */
const catchUp = (db: SqliteDatabase, options: { count: boolean; atMost?: number }): boolean => {
  if (!notes(db, "live")) return false;
  // Stopped between its last changes and taking the file's place: it no longer says what it has.
  if (value(db, `SELECT 1 FROM main.sqlite_master WHERE type = 'table' AND name = '${APPLIED}'`) === undefined) return false;
  // A rewrite is owed after an erase: that is done to the file itself, and a copy never stands in for it.
  if (value<number>(db, "PRAGMA live.application_id") !== 0) return false;
  if (value<string>(db, `SELECT value FROM live.meta WHERE key = '${REWRITE_AFTER_ERASE}'`) === "owed") return false;
  if (schemaOf(db, "main") !== schemaOf(db, "live") || !sameIndexes(db)) return false;
  const tables = tablesOf(db);
  const wanted = new Set(triggersOf(tables));
  const noting = notedTriggers(db, "live");
  if (noting.length !== wanted.size || !noting.every((trigger) => wanted.has(trigger.sql))) return false;

  const applied = value<number>(db, `SELECT n FROM main.${APPLIED}`) ?? 0;
  // The last note it has stays in the live database (`forgetApplied`). Without it, these are another copy's notes.
  if (value(db, `SELECT 1 FROM live.${CHANGES} WHERE n = ${applied}`) === undefined) return false;
  const last = value<number>(db, `SELECT max(n) FROM live.${CHANGES}`) ?? applied;
  if (options.atMost !== undefined && last - applied > options.atMost) return false;
  const changed = new Map<string, (string | number)[]>();
  for (const row of rows<{ tbl: string; place: string | number }>(db, `SELECT DISTINCT tbl, place FROM live.${CHANGES} WHERE n > ${applied}`)) {
    const places = changed.get(row.tbl);
    if (places) places.push(row.place);
    else changed.set(row.tbl, [row.place]);
  }
  const at = (table: Table, places: (string | number)[]) => (table.rowid ? [`rowid IN (${places.join(", ")})`] : places.map(String));
  // All that changed goes first, so nothing old is in the way of a row that comes.
  for (const mode of ["out", "in"] as const) {
    for (const table of tables) {
      const places = changed.get(table.name) ?? [];
      const columns = [...(table.rowid && !table.numbered ? ["rowid"] : []), ...table.columns.map(name)].join(", ");
      for (let from = 0; from < places.length; from += 500) {
        for (const where of at(table, places.slice(from, from + 500))) {
          db.exec(
            mode === "out"
              ? `DELETE FROM main.${name(table.name)} WHERE ${where}`
              : `INSERT INTO main.${name(table.name)} (${columns}) SELECT ${columns} FROM live.${name(table.name)} WHERE ${where}`,
          );
        }
      }
    }
  }
  const own = rows<{ name: string }>(db, "SELECT name FROM main.sqlite_master WHERE type = 'table'").map((table) => table.name).filter((table) => OWN_TABLES.has(table));
  for (const table of own) {
    db.exec(`DELETE FROM main.${name(table)}`);
    db.exec(`INSERT INTO main.${name(table)} SELECT * FROM live.${name(table)}`);
  }
  db.exec(`DELETE FROM main.${APPLIED}`);
  db.exec(`INSERT INTO main.${APPLIED} (n) VALUES (${last})`);
  return (
    !options.count ||
    tables.every((table) => {
      const sum = table.rowid ? "count(*) || ' ' || total(rowid % 2147483647)" : "count(*)";
      return value(db, `SELECT ${sum} FROM main.${name(table.name)}`) === value(db, `SELECT ${sum} FROM live.${name(table.name)}`);
    })
  );
};

/** The live database no longer needs to say what the copy has; the last note stays, so numbers never come twice. */
const forgetApplied = (db: SqliteDatabase): void => {
  const applied = value<number>(db, `SELECT n FROM main.${APPLIED}`) ?? 0;
  try {
    db.exec(`DELETE FROM live.${CHANGES} WHERE n < ${applied}`);
  } catch (error) {
    if (!busy(error)) throw error;
  }
};

/** Drops the copy from a process that has the database closed. */
export const giveUpCompactCopy = (open: OpenDatabase, file: string): void => {
  const db = open(file);
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    inTransaction(db, "BEGIN IMMEDIATE", () => dropCompactCopy(db));
  } finally {
    db.close();
  }
};

/** Writes the copy, in a process of its own: it takes as long as the live data is large, and nobody waits for it. */
export const makeCompactCopy = (file: string, open: OpenDatabase): boolean => {
  const partial = partialOf(file);
  let good = false;
  try {
    const live = open(file);
    try {
      live.exec("PRAGMA busy_timeout = 5000");
      inTransaction(live, "BEGIN IMMEDIATE", () => {
        dropCompactCopy(live);
        live.exec(`CREATE TABLE ${CHANGES} (n INTEGER PRIMARY KEY, tbl TEXT NOT NULL, place NOT NULL)`);
        // From a number of its own, so an older copy that couldn't be deleted (open, on Windows) never passes for this one's.
        live.exec(`INSERT INTO ${CHANGES} (n, tbl, place) VALUES (${Math.floor(Math.random() * 2 ** 48) + 1}, '', 0)`);
        for (const sql of triggersOf(tablesOf(live))) live.exec(sql);
      });
      live.exec(`VACUUM INTO ${text(partial)}`);
    } finally {
      live.close();
    }
    const copy = openCopy(open, partial, file);
    try {
      inTransaction(copy, "BEGIN IMMEDIATE", () => {
        for (const trigger of rows<{ name: string }>(copy, "SELECT name FROM main.sqlite_master WHERE type = 'trigger'")) {
          copy.exec(`DROP TRIGGER main.${name(trigger.name)}`);
        }
        copy.exec(`CREATE TABLE main.${APPLIED} (n INTEGER NOT NULL)`);
        copy.exec(`INSERT INTO main.${APPLIED} (n) SELECT coalesce(max(n), 0) FROM main.${CHANGES}`);
        copy.exec(`DROP TABLE main.${CHANGES}`);
      });
      good = inTransaction(copy, "BEGIN", () => catchUp(copy, { count: true }));
      if (good) forgetApplied(copy);
    } finally {
      copy.close();
    }
    if (good) {
      chmodSync(partial, statSync(file).mode & 0o777);
      flush(partial, "r+");
      renameSync(partial, copyOf(file));
      const now = open(file);
      try {
        good = notes(now);
      } finally {
        now.close();
      }
    }
    return good;
  } finally {
    if (!good) giveUpCompactCopy(open, file);
  }
};

/** Brings the copy up to date while everything goes on, so a start has little left to do. Drops one that can't be. */
export const catchUpCompactCopy = (file: string, open: OpenDatabase): boolean => {
  let good = false;
  try {
    const copy = openCopy(open, copyOf(file), file);
    try {
      good = inTransaction(copy, "BEGIN", () => catchUp(copy, { count: true }));
      if (good) forgetApplied(copy);
    } finally {
      copy.close();
    }
    return good;
  } finally {
    if (!good) giveUpCompactCopy(open, file);
  }
};

const busy = (error: unknown) => /SQLITE_(BUSY|LOCKED)|database is locked|database table is locked/i.test(`${(error as { code?: unknown } | null)?.code ?? ""} ${String(error)}`);

const flush = (file: string, flags: "r" | "r+"): void => {
  const opened = openSync(file, flags);
  try {
    fsyncSync(opened);
  } finally {
    closeSync(opened);
  }
};

/** SQLite counts every write to a database in its header. */
const writesTo = (file: string): number => {
  const header = Buffer.alloc(4);
  const opened = openSync(file, "r");
  try {
    readSync(opened, header, 0, 4, 24);
  } finally {
    closeSync(opened);
  }
  return header.readUInt32BE(0);
};

const RENAME_TRIES = 10;
const RENAME_WAIT_MS = 20;
/**
 * Windows renames nothing over a file that is open, so the file is let go of first: false when something was written to it
 * since. It also refuses while anything else has the file open, which a virus scanner does for a moment.
 */
const swapLetGo = (file: string, writes: number): boolean => {
  for (let left = RENAME_TRIES; ; left -= 1) {
    if (writesTo(file) !== writes) return false;
    try {
      renameSync(takingOf(file), file);
      return true;
    } catch (error) {
      if (left === 1 || !/^(EPERM|EACCES|EBUSY)$/.test(String((error as { code?: unknown }).code))) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RENAME_WAIT_MS);
    }
  }
};

/**
 * What a program opened just before the swap, and hasn't read from yet, is the old file, while SQLite looks for its log by
 * name: it would find the new file's and write into that. So the old file stays locked for as long as this process lives,
 * emptied, since its room only comes back once nothing has it open. Closing either of these would let the lock go.
 */
const replaced: { db: SqliteDatabase; file: number }[] = [];

/** Holding the file took it out of WAL mode. Whoever opens it next would have to change that, which fails while another writes. */
const backToWal = (file: string, open: OpenDatabase): void => {
  try {
    const db = open(file);
    try {
      db.exec("PRAGMA busy_timeout = 100");
      value(db, "PRAGMA journal_mode = WAL");
    } finally {
      db.close();
    }
  } catch (error) {
    // Something else has it open already, and changes it itself.
    if (!busy(error)) throw error;
  }
};

/**
 * Puts the copy in the file's place. `busy`: something still has the file open, and nothing changed. The file is held
 * from before the last changes are read until after the rename, so nothing can be written that the copy doesn't have;
 * who already waited for the old file finds it locked, and gets the new one by opening it again.
 *
 * The window waits for this, so the copy is flushed to the disk once, when it is complete: a stop before that leaves one
 * by the name that is only deleted.
 */
export const takeCompactCopy = (file: string, open: OpenDatabase): "taken" | "busy" | "none" => {
  if (!existsSync(copyOf(file))) return "none";
  const copy = takingOf(file);
  const before = statSync(file).size;
  let renamed = false;
  let leftWal = false;
  let untouched = true;
  let taken = false;
  let writes = 0;
  const swap = (db: SqliteDatabase) => {
    const old = openSync(file, "r+");
    try {
      renameSync(copy, file);
    } catch (error) {
      closeSync(old);
      throw error;
    }
    replaced.push({ db, file: old });
    // Before the old file is emptied: until the disk has the rename, a power cut brings that one back.
    flush(path.dirname(file), "r");
  };
  const letGo = (): "busy" => {
    try {
      if (renamed) renameSync(copy, copyOf(file));
    } catch {
      // An erase took it away, or it goes at the next look (`compactCopyBehind`).
    }
    if (leftWal) backToWal(file, open);
    return "busy";
  };
  /** Left by a catch-up that was stopped, and found by the copy's own name only: SQLite has to undo it before the copy is renamed. */
  const stopped = () => existsSync(`${copyOf(file)}-journal`);
  const undoStopped = () => {
    const db = open(copyOf(file));
    try {
      // Refused while a catch-up is still at it. One stopped before it changed anything leaves a journal that only the next
      // write takes away, and SQLite doesn't write a row that stays the same.
      inTransaction(db, "BEGIN IMMEDIATE", () => {
        db.exec(`UPDATE ${APPLIED} SET n = n + 1`);
        db.exec(`UPDATE ${APPLIED} SET n = n - 1`);
      });
    } finally {
      db.close();
    }
  };
  const attempt = (): boolean => {
    // The window's own thread would wait here: whoever calls tries again instead.
    const db = openCopy(open, copy, file, 0);
    try {
      db.exec("PRAGMA main.journal_mode = MEMORY");
      db.exec("PRAGMA main.synchronous = OFF");
      // Locked from the moment it leaves WAL mode: one that turned that back on in between would leave a log under the
      // file's name, which SQLite would then put into the new file.
      db.exec("PRAGMA live.locking_mode = EXCLUSIVE");
      if (value<string>(db, "PRAGMA live.journal_mode = DELETE") !== "delete") return false;
      leftWal = true;
      db.exec("BEGIN EXCLUSIVE");
      if (existsSync(`${file}-wal`)) {
        db.exec("ROLLBACK");
        return false;
      }
      untouched = false;
      // Looked at again now that nothing else can be writing the copy.
      taken = !stopped() && catchUp(db, { count: false, atMost: MAX_LEFT_AT_START });
      if (taken) {
        db.exec(`DROP TABLE main.${APPLIED}`);
        for (const trigger of rows<{ name: string; sql: string }>(db, "SELECT name, sql FROM live.sqlite_master WHERE type = 'trigger' ORDER BY rowid")) {
          if (!trigger.name.startsWith(TRIGGERS)) db.exec(trigger.sql);
        }
        using(
          db,
          `INSERT INTO main.meta (key, value, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
          (statement) => {
            statement.run(FREELIST_RECLAIMED, JSON.stringify({ at: Date.now(), fileBytesBefore: before, how: "copy" }), Date.now());
            // Nothing deleted ever got into the copy, and one is never taken while a rewrite is owed.
            statement.run(REWRITE_AFTER_ERASE, "done", Date.now());
          },
        );
        db.exec(`PRAGMA main.user_version = ${value<number>(db, "PRAGMA live.user_version") ?? 0}`);
      }
      db.exec(taken ? "COMMIT" : "ROLLBACK");
      if (taken) flush(copy, "r+");
      if (process.platform === "win32") writes = writesTo(file);
      else if (taken) swap(db);
      return true;
    } finally {
      if (!replaced.some((held) => held.db === db)) db.close();
    }
  };
  try {
    if (stopped()) undoStopped();
    renameSync(copyOf(file), copy);
    renamed = true;
    if (!attempt()) return letGo();
    if (taken && process.platform === "win32") taken = swapLetGo(file, writes);
  } catch (error) {
    // Windows doesn't rename a copy that a catch-up has open.
    if (untouched && (busy(error) || /^(EPERM|EACCES|EBUSY)$/.test(String((error as { code?: unknown }).code)))) return letGo();
    removeCopy(file);
    if (leftWal) {
      try {
        backToWal(file, open);
      } catch {
        // What stopped the swap is what gets reported.
      }
    }
    throw error;
  }
  if (!taken) removeCopy(file);
  backToWal(file, open);
  // Last and off this thread: gigabytes take a second to give back.
  const old = taken ? replaced.at(-1) : undefined;
  if (old) ftruncate(old.file, 0, () => undefined);
  return taken ? "taken" : "none";
};
