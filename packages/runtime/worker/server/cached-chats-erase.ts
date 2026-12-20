import { desktopTransaction } from "@stella/node-shared/storage/desktop-transaction.js";
import {
  ErasedRuns,
  withoutQuotedLines,
  writtenTime,
  type ErasedQuotesList,
} from "@stella/contracts/erased-quotes";
import type { SqliteDatabase } from "@stella/node-shared/storage/shared";

const PAGE = 200;
/** The last row a look read. A chat dropped and saved again gets the same row numbers, so it says whose it was too. */
type LastRow = { row: number; conversation_id: string; seq: number };
type Row = {
  row: number;
  account_scope: string;
  owner_generation: string;
  conversation_id: string;
  record_json: string;
};

const lookedThrough = new WeakMap<SqliteDatabase, Map<string, LastRow>>();
/**
 * Drops the saved copy of each chat (the window's, in the same database) that quotes something erased, and says how many
 * went. A chat that is open is saved again from the cloud, one that isn't loads when it is opened. Only what was saved
 * since the last look with the same list is read. The person's own messages don't count, nor does what was written once
 * they had `said` the same again (with the times by the cloud's clock, like those in the saved copies).
 */
export const forgetCachedChats = async (
  db: SqliteDatabase,
  listId: string,
  quotes: ErasedQuotesList,
  said?: unknown,
): Promise<number> => {
  if (
    !db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'cloud_conversation_cache_records'",
      )
      .get()
  )
    return 0;
  const looked = lookedThrough.get(db) ?? new Map<string, LastRow>();
  lookedThrough.set(db, looked);
  const last = "SELECT rowid AS \"row\", conversation_id, seq FROM cloud_conversation_cache_records";
  const newest = db.prepare(`${last} ORDER BY rowid DESC LIMIT 1`).get() as LastRow | undefined;
  if (!newest) return 0;
  const from = looked.get(listId);
  const still = from && (db.prepare(`${last} WHERE rowid = ?`).get(from.row) as LastRow | undefined);
  const start = still?.conversation_id === from?.conversation_id && still?.seq === from?.seq ? (from?.row ?? 0) : 0;
  if (newest.row === start) return 0;
  const runs = ErasedRuns.fromJSON(quotes.runs).withSaid(ErasedRuns.fromJSON(said));
  const quoting = new Map<string, Row>();
  for (let after = start; ;) {
    const rows = db
      .prepare(
        `SELECT rowid AS "row", account_scope, owner_generation, conversation_id, record_json
           FROM cloud_conversation_cache_records WHERE rowid > ? ORDER BY rowid LIMIT ${PAGE}`,
      )
      .all(after) as Row[];
    for (const row of rows) {
      const chat = JSON.stringify([
        row.account_scope,
        row.owner_generation,
        row.conversation_id,
      ]);
      if (quoting.has(chat)) continue;
      const record = JSON.parse(row.record_json) as { role?: unknown; hidden?: unknown; payload?: unknown; createdAtMs?: unknown };
      if (record.role === "user" && record.hidden !== true) continue;
      runs.at(writtenTime(record.payload, Number(record.createdAtMs) || 0));
      if (withoutQuotedLines(record, { runs })) quoting.set(chat, row);
    }
    if (rows.length < PAGE) break;
    after = rows.at(-1)!.row;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  if (quoting.size === 0) {
    looked.set(listId, newest);
    return 0;
  }
  desktopTransaction(db, () => {
    for (const { account_scope, owner_generation, conversation_id } of quoting.values()) {
      for (const table of ["cloud_conversation_cache_records", "cloud_conversation_cache_meta"]) {
        db.prepare(`DELETE FROM ${table} WHERE account_scope = ? AND owner_generation = ? AND conversation_id = ?`).run(account_scope, owner_generation, conversation_id);
      }
    }
  });
  return quoting.size;
};
