import type { JobDef, Migration, OwnerContext } from "./registry.js";

// Live sockets and their args already survive hibernation. Persist only the
// subscriptions awaiting a cold read, never the View or an RPC response.
export const REOPEN = "content.reopen";
const WATCHDOG = 30_000;
export const recovery: Migration = {
  id: "content.5-live-recovery",
  statements: [
    `CREATE TABLE content_live_wait (
       conn_id TEXT NOT NULL, sub_id TEXT NOT NULL, due INTEGER NOT NULL, failures INTEGER NOT NULL,
       PRIMARY KEY(conn_id,sub_id)
     ) WITHOUT ROWID`,
    "CREATE INDEX content_live_due ON content_live_wait(due)",
    `CREATE TRIGGER content_unsubscribe AFTER DELETE ON owner_live_subs
     BEGIN DELETE FROM content_live_wait WHERE conn_id=OLD.conn_id AND sub_id=OLD.sub_id; END`,
  ],
};

type Wait = { conn_id: string; sub_id: string; failures: number };
export const finishOpen = (sql: SqlStorage, conn: string, sub: string) => {
  sql.exec("DELETE FROM content_live_wait WHERE conn_id=? AND sub_id=?", conn, sub);
};

// A watchdog covers eviction before GET or before send. After an actual
// network failure release the archive reservation and retry by alarm, with
// exponential backoff and jitter. Never turn an open into an empty value.
export const trackOpen = (ctx: OwnerContext, conn: string, sub: string, failures: number, failed = false) => {
  const delay = failed ? Math.floor(Math.min(16_000, 500 * 2 ** Math.min(failures, 5)) * (1 + Math.random() * 0.25)) : WATCHDOG;
  const due = Date.now() + delay;
  ctx.storage.sql.exec(
    `INSERT INTO content_live_wait(conn_id,sub_id,due,failures) VALUES (?,?,?,?)
     ON CONFLICT(conn_id,sub_id) DO UPDATE SET due=excluded.due,failures=excluded.failures`,
    conn, sub, due, failures,
  );
  if (ctx.db.one("SELECT 1 FROM owner_jobs WHERE id=? AND run_at<=?", REOPEN, due)) return;
  ctx.jobs.schedule(REOPEN, due, null, { id: REOPEN });
  // Live messages don't necessarily enter the ordinary job drain.
  ctx.host.runArchive?.(() => ctx.storage.sync());
};

export const reopen: JobDef = {
  maxAttempts: Infinity,
  run: (ctx) => {
    const rows = ctx.db.all<Wait>(
      "SELECT conn_id,sub_id,failures FROM content_live_wait WHERE due<=? ORDER BY due LIMIT 32", ctx.now,
    );
    for (const row of rows) {
      // Re-validate the hibernated socket and current subscription. This
      // launches detached Live work; no R2 I/O blocks the alarm drain.
      if (!ctx.resumeOpen?.(row.conn_id, row.sub_id, row.failures)) finishOpen(ctx.storage.sql, row.conn_id, row.sub_id);
    }
    const next = ctx.db.one<{ due: number }>("SELECT due FROM content_live_wait ORDER BY due LIMIT 1");
    if (next) ctx.jobs.schedule(REOPEN, next.due, null, { id: REOPEN });
  },
};
