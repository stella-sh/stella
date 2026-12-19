import { ErasedRuns } from "@stella/contracts/erased-quotes";
import type { JournalCrypto } from "../journal-crypto.js";
import { log } from "./support.js";

const PART_CHARS = 1_000_000;
/** The longest a finished erase's list is kept for what is looked at later. */
const KEEP_MS = 30 * 24 * 60 * 60_000;

const hasTable = (sql: SqlStorage, name: string): boolean => sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", name).toArray().length > 0;

/** When the oldest list kept in this conversation has to go, if there is one. */
export const keptQuotesUntil = (sql: SqlStorage): number | undefined => {
  if (!hasTable(sql, "erased_quotes_kept")) return undefined;
  const { at } = sql.exec<{ at: number | null }>("SELECT MIN(erased_at) AS at FROM erased_quotes_kept").one();
  return at === null ? undefined : at + KEEP_MS;
};

export const dropOldKeptQuotes = (sql: SqlStorage, now: number): void => {
  if (!hasTable(sql, "erased_quotes_kept")) return;
  sql.exec("DELETE FROM erased_quotes_kept WHERE erased_at <= ?", now - KEEP_MS);
  if (keptQuotesUntil(sql) === undefined) sql.exec("DROP TABLE erased_quotes_kept");
};

/**
 * What one erase looks for in the messages that stay, kept between its requests: the messages it came from are emptied
 * before all the others are looked through. The words could be worked out from it, so it is only ever stored encrypted
 * with the conversation's own key, and not at all without one.
 */
export class ErasedQuotesStore {
  runs = new ErasedRuns();
  /** Erased messages' numbers, by when each was written. */
  places = new Map<string, number>();
  /** The first of them in the model's history, where it has another number. */
  inModelHistory = Infinity;

  constructor(
    private readonly sql: SqlStorage,
    private readonly crypto: JournalCrypto | null,
  ) {
    if (!crypto || !hasTable(this.sql, "erase_quotes")) return;
    const text = this.sql.exec<{ text: string }>("SELECT text FROM erase_quotes ORDER BY part").toArray().map((row) => crypto.decryptText(row.text)).join("");
    if (!text) return;
    const saved = JSON.parse(text) as { runs: unknown; places: Array<[string, number]>; inModelHistory?: number | null };
    this.runs = ErasedRuns.fromJSON(saved.runs);
    this.places = new Map(saved.places);
    this.inModelHistory = saved.inModelHistory ?? Infinity;
  }

  save(): void {
    this.drop();
    const parts = this.sealed({ runs: this.runs, places: [...this.places], inModelHistory: this.inModelHistory });
    if (!parts) return;
    this.sql.exec("CREATE TABLE erase_quotes (part INTEGER PRIMARY KEY, text TEXT NOT NULL)");
    parts.forEach((text, part) => this.sql.exec("INSERT INTO erase_quotes (part, text) VALUES (?, ?)", part, text));
  }

  drop(): void {
    this.sql.exec("DROP TABLE IF EXISTS erase_quotes");
  }

  /**
   * Keeps a finished erase's list, with the threads it was about: the person's other chats, what helpers kept and a
   * helper's card may say the same, and once the messages are empty nothing else knows what to look for there. It goes
   * after `KEEP_MS` at the latest (`dropOldKeptQuotes`).
   */
  keep(threads: { prefix: string; ids: string[] | null }, now: number): void {
    const parts = this.places.size > 0 ? this.sealed({ runs: this.runs, places: [...this.places], threads }) : undefined;
    if (parts) {
      this.sql.exec("CREATE TABLE IF NOT EXISTS erased_quotes_kept (erased_at INTEGER NOT NULL, part INTEGER NOT NULL, text TEXT NOT NULL, PRIMARY KEY (erased_at, part))");
      parts.forEach((text, part) => this.sql.exec("INSERT OR REPLACE INTO erased_quotes_kept (erased_at, part, text) VALUES (?, ?, ?)", now, part, text));
    }
    this.drop();
  }

  private sealed(list: unknown): string[] | undefined {
    const { crypto } = this;
    if (!crypto) {
      log("error", "erased_quotes_not_stored", { reason: "no_key" });
      return undefined;
    }
    const text = JSON.stringify(list);
    return Array.from({ length: Math.ceil(text.length / PART_CHARS) }, (_, part) => crypto.encryptText(text.slice(part * PART_CHARS, (part + 1) * PART_CHARS)));
  }
}
