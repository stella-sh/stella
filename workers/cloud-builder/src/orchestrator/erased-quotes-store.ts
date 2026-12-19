import { ErasedRuns } from "@stella/contracts/erased-quotes";

const PART_CHARS = 1_000_000;

/**
 * What one erase looks for in the messages that stay, kept between its requests: the messages it came from are emptied
 * before all the others are looked through. It goes in the step that marks the erase done, and nowhere else.
 */
export class ErasedQuotesStore {
  runs = new ErasedRuns();
  /** Erased messages' numbers, by when each was written. */
  places = new Map<string, number>();
  /** The first of them in the model's history, where it has another number. */
  inModelHistory = Infinity;

  constructor(private readonly sql: SqlStorage) {
    if (!this.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'erase_quotes'").toArray().length) return;
    const text = this.sql.exec<{ text: string }>("SELECT text FROM erase_quotes ORDER BY part").toArray().map((row) => row.text).join("");
    if (!text) return;
    const saved = JSON.parse(text) as { runs: unknown; places: Array<[string, number]>; inModelHistory?: number | null };
    this.runs = ErasedRuns.fromJSON(saved.runs);
    this.places = new Map(saved.places);
    this.inModelHistory = saved.inModelHistory ?? Infinity;
  }

  save(): void {
    this.sql.exec("CREATE TABLE IF NOT EXISTS erase_quotes (part INTEGER PRIMARY KEY, text TEXT NOT NULL)");
    this.sql.exec("DELETE FROM erase_quotes");
    const text = JSON.stringify({ runs: this.runs, places: [...this.places], inModelHistory: this.inModelHistory });
    for (let part = 0; part * PART_CHARS < text.length; part += 1) {
      this.sql.exec("INSERT INTO erase_quotes (part, text) VALUES (?, ?)", part, text.slice(part * PART_CHARS, (part + 1) * PART_CHARS));
    }
  }

  drop(): void {
    this.sql.exec("DROP TABLE IF EXISTS erase_quotes");
  }

  /**
   * Keeps a finished erase's list, with the threads it was about: the person's other chats, what helpers kept and a
   * helper's card may say the same, and once the messages are empty nothing else knows what to look for there. It holds
   * none of their text, only numbers made from it.
   */
  keep(threads: { prefix: string; ids: string[] | null }, now: number): void {
    if (this.places.size > 0) {
      this.sql.exec("CREATE TABLE IF NOT EXISTS erased_quotes_kept (erased_at INTEGER NOT NULL, part INTEGER NOT NULL, text TEXT NOT NULL, PRIMARY KEY (erased_at, part))");
      const text = JSON.stringify({ runs: this.runs, places: [...this.places], threads });
      for (let part = 0; part * PART_CHARS < text.length; part += 1) {
        this.sql.exec("INSERT OR REPLACE INTO erased_quotes_kept (erased_at, part, text) VALUES (?, ?, ?)", now, part, text.slice(part * PART_CHARS, (part + 1) * PART_CHARS));
      }
    }
    this.drop();
  }
}