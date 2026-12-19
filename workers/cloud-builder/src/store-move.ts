import { sha256Hex } from "./hash.js";

/**
 * Moves one store whole to the Worker that may host it next, under its own name. The new store pulls; the old one stops
 * taking writes at the first page, so nothing can change behind the copy, and keeps its rows until it is told to go.
 * Files are not touched: their names don't change. Every page is read back and compared, and so are the row counts.
 */
type Cursor = { table: number; after: number };
type Cell = SqlStorageValue;
export type DepartPage = {
  create: string | null;
  table: string | null;
  columns: string[];
  rows: Cell[][];
  digest: string;
  next: Cursor | null;
  /** On the last page. */
  end?: { counts: Record<string, number>; sequences?: Array<[string, number]>; indexes: string[]; kv: Array<[string, unknown]>; alarm: number | null };
};
export type Departing = { depart(cursor: Cursor, made?: boolean): Promise<DepartPage> };

const FIRST = Number.MIN_SAFE_INTEGER;
const ROWS = 512;
const BYTES = 512 * 1024;
const LEAVING = "move.leaving";
const ALARM = "move.alarm";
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
  sql.exec<Schema>("SELECT name,sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name").toArray();
const sequences = (sql: SqlStorage): Array<[string, number]> =>
  sql.exec("SELECT 1 FROM sqlite_master WHERE name='sqlite_sequence'").toArray().length
    ? sql.exec<{ name: string; seq: number }>("SELECT name,seq FROM sqlite_sequence").toArray().map((r) => [r.name, r.seq])
    : [];
const count = (sql: SqlStorage, table: string) => sql.exec<{ n: number }>(`SELECT count(*) n FROM ${name(table)}`).one().n;

/** Never written to, in this Worker. */
export const isBlank = (storage: DurableObjectStorage): boolean =>
  ![...storage.kv.list({ limit: 1 })].length && !tables(storage.sql).length;
export const isLeaving = (storage: DurableObjectStorage): boolean => !!storage.kv.get(LEAVING);
/** A half-copied store must not answer for the whole one. */
export const isArriving = (storage: DurableObjectStorage): boolean => !!storage.kv.get(ARRIVING);

/** `made`: the account knows the store holds something, so a blank one is not the store it means. */
export const depart = async (storage: DurableObjectStorage, cursor: Cursor, made = false): Promise<DepartPage> => {
  const { sql, kv } = storage;
  if (made && isBlank(storage)) throw Error("This store is not here");
  if (kv.get("retired") || isArriving(storage)) throw Error("This store cannot be moved");
  if (!isLeaving(storage)) {
    kv.put(ALARM, (await storage.getAlarm()) ?? 0);
    kv.put(LEAVING, true);
    await storage.deleteAlarm();
  }
  const all = tables(sql);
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
  const next = full ? { table: cursor.table, after } : cursor.table + 1 < all.length ? { table: cursor.table + 1, after: FIRST } : null;
  return {
    create: table?.sql ?? null,
    table: table?.name ?? null,
    columns,
    rows,
    digest: await digest(rows),
    next,
    ...(next
      ? {}
      : {
          end: {
            counts: Object.fromEntries(all.map((t) => [t.name, count(sql, t.name)])),
            // A table that never reuses a number must go on from its highest, even one whose row is gone.
            sequences: sequences(sql),
            indexes: sql.exec<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type IN ('index','trigger') AND sql IS NOT NULL ORDER BY type,name").toArray().map((r) => r.sql),
            kv: [...kv.list()].filter(([key]) => !key.startsWith("move.")),
            alarm: kv.get<number>(ALARM) || null,
          },
        }),
  };
};

/** Pulls for a few seconds at most. `false` means call again. */
export const arrive = async (storage: DurableObjectStorage, from: () => Departing, made = false): Promise<{ done: boolean }> => {
  const { sql, kv } = storage;
  if (kv.get(ARRIVED)) return { done: true };
  if (kv.get("retired")) throw Error("This store was erased");
  let cursor = kv.get<Cursor>(ARRIVING);
  if (!cursor) {
    if (!isBlank(storage)) throw Error("This store already holds something here");
    kv.put(ARRIVING, (cursor = { table: 0, after: FIRST }));
  }
  const until = Date.now() + 2_500;
  do {
    const page = await from().depart(cursor, made);
    const { table, columns, rows } = page;
    if (table) {
      const read = storage.transactionSync(() => {
        if (!tables(sql).some((t) => t.name === table)) sql.exec(page.create!);
        // sql-binds: a store's table has at most a dozen columns.
        const into = `INSERT OR REPLACE INTO ${name(table)}(rowid,${columns.map(name).join(",")}) VALUES(${["?", ...columns.map(() => "?")].join(",")})`;
        for (const row of rows) sql.exec(into, ...row);
        if (!rows.length) return [];
        return [...sql.exec(`SELECT rowid AS _at,${columns.map(name).join(",")} FROM ${name(table)} WHERE rowid>? AND rowid<=? ORDER BY rowid`, cursor!.after, rows.at(-1)![0]!).raw<Cell[]>()];
      });
      if ((await digest(read)) !== page.digest) throw Error("A moved page differs");
    }
    if (page.next) {
      kv.put(ARRIVING, (cursor = page.next));
      continue;
    }
    const { counts, sequences = [], indexes, kv: kept, alarm } = page.end!;
    if (made && !Object.keys(counts).length) throw Error("This store came back with nothing in it");
    for (const [each, n] of Object.entries(counts)) if (count(sql, each) !== n) throw Error("A moved table differs");
    storage.transactionSync(() => {
      for (const [table, seq] of sequences) {
        sql.exec("DELETE FROM sqlite_sequence WHERE name=?", table);
        sql.exec("INSERT INTO sqlite_sequence(name,seq) VALUES(?,?)", table, seq);
      }
      for (const index of indexes) sql.exec(index);
      for (const [key, value] of kept) kv.put(key, value);
      kv.put(ARRIVED, true);
      kv.delete(ARRIVING);
    });
    if (alarm) await storage.setAlarm(Math.max(alarm, Date.now()));
    return { done: true };
  } while (Date.now() < until);
  return { done: false };
};