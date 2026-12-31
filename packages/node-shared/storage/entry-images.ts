import type { Database } from "bun:sqlite";
import { sleep } from "../shared/effect-timers.js";
import { ENTRY_IMAGES_FORMAT, thisBuildStorageFormats, type StorageFormatsManifest } from "../storage-formats/formats.js";

/**
 * How a conversation store (`~/.stella/agent/<chat>.sqlite`) keeps the images its entries hold.
 *
 * Pi writes an entry as one JSON text, a screenshot in it as base64: a third larger than its bytes, and written again
 * each time the same picture comes back. On a much-used computer that is two thirds of the file. Here an entry's long
 * base64 strings are kept as bytes in `stella_images`, once each, and the entry holds `stella-image:<sha256>` in their
 * place; a tool result whose `details` repeats its own text holds `stella-same:<which text>`. Reading puts both back,
 * so what Pi, history and every other caller of the store sees is the text that was written, to the byte: an entry is
 * only packed when unpacking gives exactly that. Everything else in the entry stays plain JSON, so SQL that looks into
 * records (usage, erase) reads packed ones as it reads any other.
 *
 * Triggers drop an image with the last entry that shows it, whoever deletes or rewrites the entry (an erase runs on a
 * connection of its own).
 */

/** Runs in the database threads too, which are started from text: plain JavaScript with no imports. */
export const ENTRY_IMAGES_SOURCE = `
const entryImages = (() => {
  const { createHash } = require("node:crypto");
  const MARK = ',"stellaImages":1';
  const IMAGE = "stella-image:";
  const SAME = "stella-same:";
  const MIN_RECORD = 4096;
  const MIN_SAME = 1024;
  const BASE64 = /"((?:data:[\\w.+\\/-]{1,64};base64,)?)([A-Za-z0-9+\\/]{4096,}={0,2})"/g;
  const IMAGE_REF = /stella-image:([0-9a-f]{64})/g;
  const DETAILS = '"details":"';
  const TEXT = '"text":"';

  const endOfString = (text, start) => {
    for (let at = text.indexOf('"', start); at >= 0; at = text.indexOf('"', at + 1)) {
      let slashes = 0;
      while (text.charCodeAt(at - 1 - slashes) === 92) slashes++;
      if (slashes % 2 === 0) return at;
    }
    return -1;
  };
  const textAt = (text, which) => {
    let at = -1;
    for (let index = 0; index <= which; index++) {
      at = text.indexOf(TEXT, at + 1);
      if (at < 0) return undefined;
    }
    const start = at + TEXT.length;
    const end = endOfString(text, start);
    return end < 0 ? undefined : text.slice(start, end);
  };

  // A record of its own could have the key, never with a reference: those are what pack() refuses.
  const isPacked = (text) => text.includes(MARK) && (text.includes(IMAGE) || text.includes(SAME));

  const pack = (text) => {
    if (text.length < MIN_RECORD || !text.endsWith("}") || text.includes(IMAGE) || text.includes(SAME) || isPacked(text)) return undefined;
    // Older account-copy checks inspect raw user and assistant records. A reference can make an
    // oversized attachment look small enough to have been copied, so only pack tool results.
    if (JSON.parse(text)?.kind !== "pi.tool-result") return undefined;
    const images = new Map();
    let out = text.replace(BASE64, (whole, prefix, encoded) => {
      const bytes = Buffer.from(encoded, "base64");
      if (bytes.toString("base64") !== encoded) return whole;
      const hash = createHash("sha256").update(bytes).digest("hex");
      images.set(hash, bytes);
      return '"' + prefix + IMAGE + hash + '"';
    });
    const details = out.indexOf(DETAILS);
    if (details >= 0) {
      const start = details + DETAILS.length;
      const end = endOfString(out, start);
      if (end - start >= MIN_SAME) {
        const value = out.slice(start, end);
        for (let which = 0; which < 4; which++) {
          const candidate = textAt(out, which);
          if (candidate === undefined) break;
          if (candidate !== value) continue;
          out = out.slice(0, start) + SAME + which + out.slice(end);
          break;
        }
      }
    }
    if (out === text) return undefined;
    return { record: out.slice(0, -1) + MARK + "}", images };
  };

  /** Where imageOf has none, the reference stays. */
  const unpack = (text, imageOf) => {
    if (!isPacked(text)) return text;
    const mark = text.lastIndexOf(MARK);
    let out = text.slice(0, mark) + text.slice(mark + MARK.length);
    const same = out.indexOf(DETAILS + SAME);
    if (same >= 0) {
      const start = same + DETAILS.length;
      const end = endOfString(out, start);
      out = out.slice(0, start) + (textAt(out, Number(out.slice(start + SAME.length, end))) ?? "") + out.slice(end);
    }
    return out.replace(IMAGE_REF, (whole, hash) => {
      const bytes = imageOf(hash);
      return bytes ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64") : whole;
    });
  };

  const SCHEMA = [
    "CREATE TABLE IF NOT EXISTS stella_images (hash TEXT PRIMARY KEY, data BLOB NOT NULL) STRICT",
    "CREATE TABLE IF NOT EXISTS stella_image_refs (entry_id INTEGER NOT NULL, hash TEXT NOT NULL, PRIMARY KEY (entry_id, hash)) STRICT, WITHOUT ROWID",
    "CREATE INDEX IF NOT EXISTS stella_image_refs_by_hash ON stella_image_refs (hash)",
    "CREATE TABLE IF NOT EXISTS stella_image_state (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), packed_through INTEGER NOT NULL, off INTEGER NOT NULL, rewrites INTEGER NOT NULL, stepped_back_at INTEGER NOT NULL) STRICT",
    "INSERT OR IGNORE INTO stella_image_state (singleton, packed_through, off, rewrites, stepped_back_at) VALUES (1, 0, 0, 0, 0)",
    "CREATE TRIGGER IF NOT EXISTS stella_images_entry_deleted AFTER DELETE ON entries BEGIN DELETE FROM stella_image_refs WHERE entry_id = old.id; UPDATE stella_image_state SET rewrites = rewrites + 1; END",
    "CREATE TRIGGER IF NOT EXISTS stella_images_entry_rewritten AFTER UPDATE OF record ON entries BEGIN DELETE FROM stella_image_refs WHERE entry_id = new.id AND instr(new.record, 'stella-image:' || hash) = 0; UPDATE stella_image_state SET rewrites = rewrites + 1; END",
    "CREATE TRIGGER IF NOT EXISTS stella_images_unused AFTER DELETE ON stella_image_refs WHEN NOT EXISTS (SELECT 1 FROM stella_image_refs WHERE hash = old.hash) BEGIN DELETE FROM stella_images WHERE hash = old.hash; END",
    "CREATE TRIGGER IF NOT EXISTS stella_images_task_deleted AFTER DELETE ON tasks BEGIN UPDATE stella_image_state SET rewrites = rewrites + 1; END",
    "CREATE TRIGGER IF NOT EXISTS stella_images_task_rewritten AFTER UPDATE ON tasks WHEN old.status = 'terminal' BEGIN UPDATE stella_image_state SET rewrites = rewrites + 1; END",
  ];
  const INSERT_ENTRIES = "INSERT INTO entries (";
  const ENTRY_COLUMNS = 5;
  /** After a step back, how long a runtime that starts may still be the version being left. */
  const STEP_BACK_SETTLES_MS = 10 * 60000;

  /** One connection's packing: \`run(sql, params)\`, \`get(sql, params)\` and \`all(sql, params)\` are its plain statements. */
  const over = ({ run, get, all }) => {
    let packing = false;
    const hasTables = () => !!get("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'stella_image_state'", []);
    const imageOf = (hash) => get("SELECT data FROM stella_images WHERE hash = ?", [hash])?.data;
    const state = () => get("SELECT packed_through, off, rewrites FROM stella_image_state WHERE singleton = 1", []);
    const keep = (entryId, images) => {
      for (const [hash, bytes] of images) {
        run("INSERT OR IGNORE INTO stella_images (hash, data) VALUES (?, ?)", [hash, bytes]);
        run("INSERT OR IGNORE INTO stella_image_refs (entry_id, hash) VALUES (?, ?)", [entryId, hash]);
      }
    };
    const readRow = (row) => {
      if (!row || typeof row.record !== "string" || !isPacked(row.record)) return true;
      let whole = true;
      row.record = unpack(row.record, (hash) => {
        const image = imageOf(hash);
        if (!image) whole = false;
        return image;
      });
      return whole;
    };
    const readsEntries = (sql) => sql.includes("FROM entries ");
    return {
      imageOf,
      hasTables,
      state,
      /**
       * Inside a write transaction: from here on new entries are packed. Not in a store stepped back for an older version
       * while this process ran, or just before it started: that version is about to open it.
       */
      start() {
        for (const sql of SCHEMA) run(sql, []);
        const startedAt = Math.round(Date.now() - process.uptime() * 1000);
        run("UPDATE stella_image_state SET off = 0 WHERE off <> 0 AND stepped_back_at < ?", [startedAt - STEP_BACK_SETTLES_MS]);
        packing = state().off === 0;
      },
      /** What query reads (a row or rows), entries whole. An image put back into its entry since is read there. */
      read(sql, query) {
        for (let left = 3; ; left--) {
          const found = query();
          if (!found || !readsEntries(sql)) return found;
          let whole = true;
          for (const row of Array.isArray(found) ? found : [found]) whole = readRow(row) && whole;
          if (whole || left === 0) return found;
        }
      },
      /** A statement about to run inside the commit: an entry insert's images are stored and its records packed. */
      params(sql, params) {
        if (!packing || !sql.startsWith(INSERT_ENTRIES) || params.length % ENTRY_COLUMNS !== 0) return params;
        let out = params;
        for (let at = 0; at < params.length; at += ENTRY_COLUMNS) {
          const record = params[at + 4];
          const packed = typeof record === "string" ? pack(record) : undefined;
          if (!packed) continue;
          if (out === params) {
            // An older version took the store over while this one had it open: it reads plain entries only.
            if (state().off) {
              packing = false;
              return params;
            }
            out = params.slice();
          }
          keep(params[at], packed.images);
          out[at + 4] = packed.record;
        }
        return out;
      },
      /** Inside a write transaction: packs older entries for about \`budgetMs\`; true when none are left. */
      packOlder(budgetMs) {
        const until = performance.now() + budgetMs;
        const at = state();
        if (!at || at.off) return true;
        const last = get("SELECT max(id) AS id FROM entries", [])?.id ?? 0;
        let through = at.packed_through;
        while (through < last && performance.now() < until) {
          const top = Math.min(last, through + 2000);
          const ids = all("SELECT id FROM entries WHERE id > ? AND id <= ? AND octet_length(record) >= " + MIN_RECORD + " ORDER BY id", [through, top]);
          let stopped = false;
          for (const { id } of ids) {
            const record = get("SELECT record FROM entries WHERE id = ?", [id]).record;
            const packed = pack(record);
            if (packed && unpack(packed.record, (hash) => packed.images.get(hash)) === record) {
              keep(id, packed.images);
              run("UPDATE entries SET record = ? WHERE id = ?", [packed.record, id]);
            }
            through = id;
            if (performance.now() >= until) {
              stopped = true;
              break;
            }
          }
          if (!stopped) through = top;
        }
        run("UPDATE stella_image_state SET packed_through = ? WHERE singleton = 1", [through]);
        return through >= last;
      },
      /** Inside a write transaction: puts entries back as Pi writes them, for a version that reads only those. */
      unpackSome(budgetMs) {
        const until = performance.now() + budgetMs;
        if (state().off !== 1) {
          run("UPDATE stella_image_state SET off = 1, packed_through = 0", []);
          this.unpacked = 0;
        }
        run("UPDATE stella_image_state SET stepped_back_at = ?", [Date.now()]);
        for (;;) {
          const rows = all("SELECT id FROM entries WHERE id > ? AND instr(record, '" + MARK + "') > 0 ORDER BY id LIMIT 50", [this.unpacked ?? 0]);
          for (const { id } of rows) {
            const { record } = get("SELECT record FROM entries WHERE id = ?", [id]);
            run("UPDATE entries SET record = ? WHERE id = ?", [unpack(record, imageOf), id]);
            this.unpacked = id;
            if (performance.now() >= until) return false;
          }
          if (rows.length < 50) {
            run("UPDATE stella_image_state SET off = 2 WHERE singleton = 1", []);
            return true;
          }
        }
      },
    };
  };
  return { pack, unpack, isPacked, over, MIN_RECORD, IMAGE_REF };
})();
`;

type Params = readonly unknown[];
export type EntryImagesConnection = {
  run(sql: string, params: Params): void;
  get(sql: string, params: Params): Record<string, unknown> | undefined;
  all(sql: string, params: Params): Record<string, unknown>[];
};
export type EntryImages = {
  imageOf(hash: string): Uint8Array | undefined;
  hasTables(): boolean;
  state(): { packed_through: number; off: number; rewrites: number } | undefined;
  start(): void;
  read<T>(sql: string, query: () => T): T;
  params<T>(sql: string, params: readonly T[]): readonly T[];
  packOlder(budgetMs: number): boolean;
  unpackSome(budgetMs: number): boolean;
};
type Runtime = {
  pack(record: string): { record: string; images: Map<string, Uint8Array> } | undefined;
  unpack(record: string, imageOf: (hash: string) => Uint8Array | undefined): string;
  isPacked(record: string): boolean;
  over(connection: EntryImagesConnection): EntryImages;
};

let runtime: Runtime | undefined;
export const entryImages = (): Runtime =>
  (runtime ??= new Function("require", `${ENTRY_IMAGES_SOURCE}\nreturn entryImages;`)((name: string) => process.getBuiltinModule(name)) as Runtime);

export const entryImagesOver = (database: Database): EntryImages =>
  entryImages().over({
    run: (sql, params) => void database.query(sql).run(...(params as [])),
    get: (sql, params) => (database.query(sql).get(...(params as [])) as Record<string, unknown> | null) ?? undefined,
    all: (sql, params) => database.query(sql).all(...(params as [])) as Record<string, unknown>[],
  });

/** Whether every version that may open this data reads packed entries. A manifest without the format is an older version. */
export const readsEntryImages = (reader: StorageFormatsManifest | null): boolean =>
  reader === null || (reader.stores[ENTRY_IMAGES_FORMAT]?.reads ?? 0) >= 1;

/** Whether this build packs entries at all, or only reads those a later one packed. */
export const writesEntryImages = (): boolean => (thisBuildStorageFormats.stores[ENTRY_IMAGES_FORMAT]?.writes ?? 0) >= 1;

/** On the desktop host's own thread, so as much rest as work. */
const UNPACK_ROUND_MS = 25;
const UNPACK_REST_MS = 25;
/** `stella_image_state.off` once every entry is plain again; 0 while packing, 1 while unpacking. */
const UNPACKED = 2;

/** Whether a store has entries only this format's readers read whole. */
export const holdsPackedEntries = (database: Database): boolean => {
  const images = entryImagesOver(database);
  if (!images.hasTables()) return false;
  return images.state()?.off !== UNPACKED;
};

/** Every entry back to the text Pi writes, in short rounds, so a runtime that has the store open waits for none long. */
export const unpackEntries = async (database: Database): Promise<void> => {
  const images = entryImagesOver(database);
  if (!images.hasTables()) return;
  // What is written back leaves its old pages empty: an erase later on couldn't find it there.
  database.run("PRAGMA secure_delete = ON");
  while (!database.transaction(() => images.unpackSome(UNPACK_ROUND_MS)).immediate()) await sleep(UNPACK_REST_MS);
};