import { sha256Hex } from "./hash.js";

/**
 * Moves one store whole to the Worker that may host it next, under its own name. The new store pulls; the old one stops
 * taking writes at the first page, so nothing can change behind the copy, and keeps its rows until it is told to go.
 * Files are not touched: their names don't change. Every page is read back and compared, and so are the row counts.
 *
 * A large store (`live`, a Drive) keeps taking writes while it is copied. It notes the rows they touch, sends those again,
 * and stops taking writes only for the last of them.
 *
 * A copy has a name. The store it copies knows that name, and answers any other with "start over", so a copy that was
 * thrown away can never go on from where it was. The same goes when the store's tables changed since the copy began: a
 * place among them would then mean another table.
 */
type Cursor = { table: number; after: number; copy?: string; live?: boolean };
type Cell = SqlStorageValue;
export type DepartPage = {
  create: string | null;
  table: string | null;
  columns: string[];
  rows: Cell[][];
  digest: string;
  /** Rows written during a live copy, as they are now. No row: it was deleted. */
  edits?: Edit[];
  next: Cursor | null;
  /** This copy cannot go on and has to start over. */
  over?: true;
  /** On the last page. */
  end?: { counts: Record<string, number>; sequences?: Array<[string, number]>; indexes: string[]; kv: Array<[string, unknown]>; alarm: number | null };
};
type Edit = { table: string; columns: string[]; rid: number; row: Cell[] | null };
export type Departing = { depart(cursor: Cursor, made?: boolean): Promise<DepartPage>; stay(copy?: string): Promise<void> };

const FIRST = Number.MIN_SAFE_INTEGER;
const ROWS = 512;
const BYTES = 512 * 1024;
const LEAVING = "move.leaving";
const ALARM = "move.alarm";
const COPY = "move.copy";
const PAST = "move.past";
const SHAPE = "move.shape";
const ARRIVING = "move.arriving";
const ARRIVED = "move.arrived";

const plain = (value: Cell) =>
  value instanceof ArrayBuffer ? { b: Array.from(new Uint8Array(value), (x) => x.toString(16).padStart(2, "0")).join("") } : value;
const digest = (rows: Cell[][]) => sha256Hex(JSON.stringify(rows.map((row) => row.map(plain))));
const size = (row: Cell[]) =>
  row.reduce<number>((n, v) => n + (typeof v === "string" ? v.length * 2 : v instanceof ArrayBuffer ? v.byteLength : 8), 16);
const name = (text: string) => {
  if (!/^[a-z_][a-z0-9_]*$/.test(text)) throw Error("Unexpected name in a store");
  return text;
};
type Schema = { name: string; sql: string };
const tables = (sql: SqlStorage) =>
  sql.exec<Schema>("SELECT name,sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name<>'move_edits' ORDER BY name").toArray();
const sequences = (sql: SqlStorage): Array<[string, number]> =>
  sql.exec("SELECT 1 FROM sqlite_master WHERE name='sqlite_sequence'").toArray().length
    ? sql.exec<{ name: string; seq: number }>("SELECT name,seq FROM sqlite_sequence WHERE name<>'move_edits'").toArray().map((r) => [r.name, r.seq])
    : [];
const shape = (all: Schema[]) => JSON.stringify(all.map((t) => [t.name, t.sql]));
const count = (sql: SqlStorage, table: string) => sql.exec<{ n: number }>(`SELECT count(*) n FROM ${name(table)}`).one().n;

/** Never written to, in this Worker. */
export const isBlank = (storage: DurableObjectStorage): boolean =>
  ![...storage.kv.list({ limit: 1 })].length && !tables(storage.sql).length;
export const isLeaving = (storage: DurableObjectStorage): boolean => !!storage.kv.get(LEAVING);
/** A half-copied store must not answer for the whole one. */
export const isArriving = (storage: DurableObjectStorage): boolean => !!storage.kv.get(ARRIVING);

/** `last` reads what must not change afterwards. Nothing can run between it and the stop. */
const stopWrites = async <T>(storage: DurableObjectStorage, last: () => { value: T; stop: boolean }): Promise<T> => {
  const alarm = isLeaving(storage) ? null : ((await storage.getAlarm()) ?? 0);
  const { value, stop } = last();
  if (!stop || alarm === null) return value;
  storage.kv.put(ALARM, alarm);
  storage.kv.put(LEAVING, true);
  await storage.deleteAlarm();
  return value;
};

/** The copy came out wrong or was called off, so the original goes on as if it had never been asked to move. */
export const stay = async (storage: DurableObjectStorage, copy?: string): Promise<void> => {
  const { sql, kv } = storage;
  if (kv.get("retired") || isBlank(storage)) return;
  const current = kv.get<string>(COPY);
  const alarm = kv.get<number>(ALARM);
  const past = [copy, current].filter((x) => x !== undefined);
  const known = kv.get<string[]>(PAST) ?? [];
  if (past.some((x) => !known.includes(x))) kv.put(PAST, [...new Set([...known, ...past])].slice(-100));
  // Asked late, about a copy that another has replaced.
  if (copy !== undefined && current !== undefined && current !== copy) return;
  storage.transactionSync(() => {
    for (const { name: watch } of sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type='trigger' AND name GLOB 'move_watch_*'").toArray()) sql.exec(`DROP TRIGGER ${watch}`);
    sql.exec("DROP TABLE IF EXISTS move_edits");
    kv.delete(COPY);
    kv.delete(SHAPE);
    kv.delete(LEAVING);
    kv.delete(ALARM);
  });
  if (alarm) await storage.setAlarm(alarm);
};

/** Every write from here on leaves the number of the row it touched. A plain log: a trigger takes on the conflict rule of
 * the statement that fired it, so anything that could conflict here could also be dropped. */
const watchWrites = (storage: DurableObjectStorage, all: Schema[]): void => {
  const { sql } = storage;
  storage.transactionSync(() => {
    sql.exec("CREATE TABLE move_edits(seq INTEGER PRIMARY KEY AUTOINCREMENT, tbl TEXT NOT NULL, rid INTEGER NOT NULL)");
    for (const { name: table } of all) {
      for (const [action, rows] of [["INSERT", ["NEW"]], ["UPDATE", ["OLD", "NEW"]], ["DELETE", ["OLD"]]] as const) {
        const notes = rows.map((row) => `INSERT INTO move_edits(tbl,rid) VALUES('${name(table)}',${row}.rowid);`);
        sql.exec(`CREATE TRIGGER move_watch_${table}_${action} AFTER ${action} ON ${table} BEGIN ${notes.join(" ")} END`);
      }
    }
  });
};

/** The rows written since they were copied, up to a page of them. `cursor.after` is the last note the copy has. */
const editsPage = (sql: SqlStorage, after: number): { edits: Edit[]; through: number; more: boolean } => {
  sql.exec("DELETE FROM move_edits WHERE seq<=?", after);
  const notes = sql.exec<{ seq: number; tbl: string; rid: number }>("SELECT seq,tbl,rid FROM move_edits ORDER BY seq LIMIT ?", ROWS + 1).toArray();
  const edits: Edit[] = [];
  const seen = new Set<string>();
  let through = after;
  let bytes = 0;
  for (const { seq, tbl, rid } of notes.slice(0, ROWS)) {
    if (!seen.has(`${tbl}:${rid}`)) {
      seen.add(`${tbl}:${rid}`);
      const found = sql.exec(`SELECT * FROM ${name(tbl)} WHERE rowid=?`, rid);
      const columns = found.columnNames.map(name);
      const row = [...found.raw<Cell[]>()][0] ?? null;
      if (edits.length && row && bytes + size(row) > BYTES) return { edits, through, more: true };
      edits.push({ table: tbl, columns, rid, row });
      bytes += row ? size(row) : 16;
    }
    through = seq;
  }
  return { edits, through, more: notes.length > ROWS };
};
const digestEdits = (edits: Edit[]) =>
  sha256Hex(JSON.stringify(edits.map(({ table, rid, row }) => [table, rid, row && row.map(plain)])));

/** `made`: the account knows the store holds something, so a blank one is not the store it means. */
export const depart = async (storage: DurableObjectStorage, cursor: Cursor, made = false): Promise<DepartPage> => {
  const { sql, kv } = storage;
  if (made && isBlank(storage)) throw Error("This store is not here");
  if (kv.get("retired") || isArriving(storage)) throw Error("This store cannot be moved");
  const { copy, live } = cursor;
  const first = !cursor.table && cursor.after === FIRST;
  // A release behind sends no name, and would not know what to do with "start over".
  const over = (): DepartPage => {
    if (copy === undefined) throw Error("This store changed while it was moving");
    return { create: null, table: null, columns: [], rows: [], digest: "", next: null, over: true };
  };
  if (copy !== undefined && kv.get(COPY) !== copy) {
    if (!first || kv.get<string[]>(PAST)?.includes(copy)) return over();
    // The copy before this one was thrown away, and may have left this store stopped.
    if (kv.get(COPY) !== undefined) await stay(storage);
    storage.transactionSync(() => {
      const now = tables(sql);
      if (live) watchWrites(storage, now);
      kv.put(COPY, copy);
      kv.put(SHAPE, shape(now));
    });
  } else if (copy === undefined && first) kv.put(SHAPE, shape(tables(sql)));
  const changed = () => (kv.get<string>(SHAPE) ?? shape(all)) !== shape(tables(sql));
  const all = tables(sql);
  if (changed()) return over();
  if (!live) await stopWrites(storage, () => ({ value: undefined, stop: true }));
  const table = all[cursor.table];
  const rows: Cell[][] = [];
  let columns: string[] = [];
  let bytes = 0;
  let after = cursor.after;
  let full = false;
  if (table) {
    const found = sql.exec(`SELECT rowid AS _at,* FROM ${name(table.name)} WHERE rowid>? ORDER BY rowid LIMIT ?`, cursor.after, ROWS);
    columns = found.columnNames.slice(1).map(name);
    for (const row of found.raw<Cell[]>()) {
      if (rows.length && bytes + size(row) > BYTES) {
        full = true;
        break;
      }
      rows.push(row);
      bytes += size(row);
      after = row[0] as number;
    }
    full ||= rows.length === ROWS;
  }
  const at = (table: number, after: number): Cursor => ({ ...cursor, table, after });
  let next = full ? at(cursor.table, after) : cursor.table + 1 < all.length ? at(cursor.table + 1, FIRST) : null;
  let edits: Edit[] | undefined;
  if (live && cursor.table >= all.length) {
    const page = await stopWrites(storage, () => {
      const value = editsPage(sql, cursor.after);
      return { value, stop: !value.more };
    });
    edits = page.edits;
    if (page.more) next = at(all.length, page.through);
  } else if (live && !next) next = at(all.length, 0);
  const sum = edits ? await digestEdits(edits) : await digest(rows);
  // Nothing can run between this and the counts below.
  if (changed()) return over();
  return {
    create: table?.sql ?? null,
    table: table?.name ?? null,
    columns,
    rows,
    digest: sum,
    ...(edits ? { edits } : {}),
    next,
    ...(next
      ? {}
      : {
          end: {
            counts: Object.fromEntries(all.map((t) => [t.name, count(sql, t.name)])),
            // A table that never reuses a number must go on from its highest, even one whose row is gone.
            sequences: sequences(sql),
            indexes: sql.exec<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type IN ('index','trigger') AND sql IS NOT NULL AND name NOT GLOB 'move_watch_*' ORDER BY type,name").toArray().map((r) => r.sql),
            kv: [...kv.list()].filter(([key]) => !key.startsWith("move.")),
            alarm: kv.get<number>(ALARM) || null,
          },
        }),
  };
};

/** Pulls for a few seconds at most, and answers whether that was all. */
const pull = async (storage: DurableObjectStorage, from: () => Departing, made: boolean, live: boolean, wrote: (rows: number) => void): Promise<boolean> => {
  const { sql, kv } = storage;
  if (kv.get(ARRIVED)) return true;
  if (kv.get("retired")) throw Error("This store was erased");
  let cursor = kv.get<Cursor>(ARRIVING);
  if (cursor && !cursor.copy) {
    // Begun by a release that gave its copies no name.
    await storage.deleteAll();
    cursor = undefined;
  }
  if (!cursor) {
    if (!isBlank(storage)) throw Error("This store already holds something here");
    kv.put(ARRIVING, (cursor = { table: 0, after: FIRST, copy: crypto.randomUUID(), ...(live ? { live } : {}) }));
  }
  const { copy } = cursor;
  const wrong = async (what: string): Promise<never> => {
    // A store stopped for good by a bad copy would be worse than the move starting over. The copy goes first: if the
    // original never hears of it, the next one's first page tells it.
    await storage.deleteAll();
    await from().stay(copy).catch(() => undefined);
    throw Error(what);
  };
  const until = Date.now() + 2_500;
  do {
    const page = await from().depart(cursor, made);
    if (page.over) {
      await storage.deleteAll();
      return false;
    }
    const { table, columns, rows } = page;
    if (table) {
      const read = storage.transactionSync(() => {
        if (!tables(sql).some((t) => t.name === table)) wrote(sql.exec(page.create!).rowsWritten);
        // sql-binds: a store's table has at most a dozen columns.
        const into = `INSERT OR REPLACE INTO ${name(table)}(rowid,${columns.map(name).join(",")}) VALUES(${["?", ...columns.map(() => "?")].join(",")})`;
        for (const row of rows) wrote(sql.exec(into, ...row).rowsWritten);
        if (!rows.length) return [];
        return [...sql.exec(`SELECT rowid AS _at,${columns.map(name).join(",")} FROM ${name(table)} WHERE rowid>? AND rowid<=? ORDER BY rowid`, cursor!.after, rows.at(-1)![0]!).raw<Cell[]>()];
      });
      if ((await digest(read)) !== page.digest) await wrong("A moved page differs");
    }
    if (page.edits) {
      const { edits } = page;
      const read = storage.transactionSync(() => {
        for (const { table: each, rid, row } of edits) if (!row) wrote(sql.exec(`DELETE FROM ${name(each)} WHERE rowid=?`, rid).rowsWritten);
        for (const { table: each, columns: fields, rid, row } of edits) {
          if (!row) continue;
          // sql-binds: a store's table has at most a few dozen columns.
          wrote(sql.exec(`INSERT OR REPLACE INTO ${name(each)}(rowid,${fields.map(name).join(",")}) VALUES(${["?", ...fields.map(() => "?")].join(",")})`, rid, ...row).rowsWritten);
        }
        return edits.map((edit) => ({ ...edit, row: [...sql.exec(`SELECT ${edit.columns.map(name).join(",")} FROM ${name(edit.table)} WHERE rowid=?`, edit.rid).raw<Cell[]>()][0] ?? null }));
      });
      if ((await digestEdits(read)) !== page.digest) await wrong("A moved row differs");
    }
    if (page.next) {
      // A release behind answers with the place alone.
      kv.put(ARRIVING, (cursor = { ...cursor, ...page.next }));
      wrote(1);
      continue;
    }
    const { counts, sequences = [], indexes, kv: kept, alarm } = page.end!;
    if (made && !Object.keys(counts).length) throw Error("This store came back with nothing in it");
    const differs = Object.entries(counts).find(([each, n]) => count(sql, each) !== n)?.[0];
    if (differs) await wrong(`A moved table differs: ${differs}`);
    storage.transactionSync(() => {
      for (const [table, seq] of sequences) {
        sql.exec("DELETE FROM sqlite_sequence WHERE name=?", table);
        sql.exec("INSERT INTO sqlite_sequence(name,seq) VALUES(?,?)", table, seq);
      }
      for (const index of indexes) wrote(sql.exec(index).rowsWritten);
      for (const [key, value] of kept) kv.put(key, value);
      wrote(2 * sequences.length + kept.length + 2);
      kv.put(ARRIVED, true);
      kv.delete(ARRIVING);
    });
    if (alarm) await storage.setAlarm(Math.max(alarm, Date.now()));
    return true;
  } while (Date.now() < until);
  return false;
};

/** `done: false` means call again. `wrote`: the rows this call wrote, as Cloudflare counts them. It comes with a failure too:
 * a store that keeps coming out wrong writes the same rows over and over, and that must count towards a limit. */
export type Arrival = { done: boolean; wrote: number; failed?: string };
export const arrive = async (storage: DurableObjectStorage, from: () => Departing, made = false, live = false): Promise<Arrival> => {
  let wrote = 0;
  try {
    const done = await pull(storage, from, made, live, (rows) => {
      wrote += rows;
    });
    return { done, wrote };
  } catch (error) {
    return { done: false, wrote, failed: error instanceof Error ? error.message : String(error) };
  }
};

/** The move is called off: what arrived so far goes, and the original takes writes again. One that arrived whole has to go
 * on instead, since it may have tidied files that both name. */
export const abandon = async (storage: DurableObjectStorage, from: () => Departing): Promise<{ arrived: boolean }> => {
  const { kv } = storage;
  if (kv.get(ARRIVED)) return { arrived: true };
  const copy = kv.get<Cursor>(ARRIVING)?.copy;
  if (isArriving(storage)) await storage.deleteAll();
  await from().stay(copy);
  return { arrived: false };
};
