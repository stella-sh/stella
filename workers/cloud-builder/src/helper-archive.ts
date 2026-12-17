import type { AgentArchive, ArchivedAgent } from "@stella/agent/stella/agents";

// An index, not a second transcript. A lookup reads just one record and its
// replay receipts. Only the activation writes this format; the preceding release
// must know how to use and erase it without creating placements of its own.
export const PLACE_NEW_HELPERS: boolean = false;

export class HelperArchive implements AgentArchive {
  private exists?: boolean;
  constructor(private readonly storage: DurableObjectStorage) {}

  private installed(): boolean {
    return this.exists ??= !!this.storage.sql.exec(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='helper_pages'",
    ).next().value;
  }

  private install(): void {
    if (this.installed()) return;
    const sql = this.storage.sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS helper_pages (
      home INTEGER NOT NULL, thread TEXT NOT NULL, part INTEGER NOT NULL,
      started INTEGER NOT NULL, value TEXT NOT NULL, PRIMARY KEY(home,thread,part)
    ) WITHOUT ROWID`);
    sql.exec(`CREATE INDEX IF NOT EXISTS helper_recent ON helper_pages(home,started DESC,thread) WHERE part=0`);
    sql.exec(`CREATE TABLE IF NOT EXISTS helper_receipts (
      home INTEGER NOT NULL, call TEXT NOT NULL, thread TEXT NOT NULL, PRIMARY KEY(home,call)
    ) WITHOUT ROWID`);
    this.exists = true;
  }

  prior(home: number, key: string): string | undefined {
    if (!this.installed()) return;
    return this.storage.sql.exec<{thread: string}>(
      "SELECT thread FROM helper_receipts WHERE home=? AND call=?", home, key,
    ).next().value?.thread;
  }

  read(home: number, thread: string): ArchivedAgent | undefined {
    if (!this.installed()) return;
    let text = "";
    for (const row of this.storage.sql.exec<{value: string}>(
      "SELECT value FROM helper_pages WHERE home=? AND thread=? ORDER BY part", home, thread,
    )) text += row.value;
    return text ? JSON.parse(text) as ArchivedAgent : undefined;
  }

  recent(home: number): string[] {
    if (!this.installed()) return [];
    return this.storage.sql.exec<{thread: string}>(
      "SELECT thread FROM helper_pages WHERE home=? AND part=0 ORDER BY started DESC,thread LIMIT 40", home,
    ).toArray().map(row => row.thread);
  }

  write(home: number, thread: string, archived: ArchivedAgent): void {
    this.install();
    const sql = this.storage.sql;
    const text = JSON.stringify(archived);
    this.storage.transactionSync(() => {
      // A previously restored thread keeps its receipts and gains new ones.
      sql.exec("DELETE FROM helper_pages WHERE home=? AND thread=?", home, thread);
      for (let start = 0, part = 0; start < text.length; part++) {
        let end = Math.min(start + 128 * 1024, text.length);
        if (end < text.length && /[\ud800-\udbff]/.test(text[end - 1]!)) end--;
        sql.exec("INSERT INTO helper_pages VALUES (?,?,?,?,?)", home, thread, part, archived.record.startedAt ?? 0, text.slice(start, end));
        start = end;
      }
      for (const key of Object.keys(archived.calls)) {
        sql.exec("INSERT OR IGNORE INTO helper_receipts VALUES (?,?,?)", home, key, thread);
      }
    });
  }

  erase(matches: (threadId: string) => boolean): void {
    if (!this.installed()) return;
    const sql = this.storage.sql;
    let cursor = "";
    let parent = -1;
    for (;;) {
      const page = sql.exec<{thread: string; home: number}>(
        "SELECT thread,home FROM helper_pages WHERE part=0 AND (home,thread)>(?,?) ORDER BY home,thread LIMIT 64", parent, cursor,
      ).toArray();
      if (!page.length) break;
      for (const {home, thread} of page) {
        parent = home;
        cursor = thread;
        if (!matches(thread)) continue;
        const item = this.read(home,thread);
        this.storage.transactionSync(() => {
          for (const key of Object.keys(item?.calls ?? {})) sql.exec("DELETE FROM helper_receipts WHERE home=? AND call=?",home,key);
          sql.exec("DELETE FROM helper_pages WHERE home=? AND thread=?",home,thread);
        });
      }
    }
  }
}
