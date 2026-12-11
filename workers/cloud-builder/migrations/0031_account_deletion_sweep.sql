-- Fair account-deletion sweeps and a single completion notice
-- (src/auth/account-deletion.ts).
--
-- account_deletion_sweep is one row: the round-robin cursor over open deletions,
-- ordered by (due_at, user_id), and the lease that makes one sweep its owner. The
-- cursor moves past every row it visits, waiting or failing ones included, so
-- unfinished purges can't hold the next deletion back forever.
CREATE TABLE IF NOT EXISTS account_deletion_sweep (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  cursor_due_at INTEGER,
  cursor_user_id TEXT,
  lease_owner TEXT,
  lease_until INTEGER
);

INSERT INTO account_deletion_sweep (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

-- The completion notice is owed in the same write that marks a deletion done and
-- is delivered from that record with one idempotency key per request:
-- notice_state NULL (none) | 'owed' | 'sending' (outcome not yet recorded) | 'sent' | 'abandoned'.
ALTER TABLE account_deletions ADD COLUMN notice_state TEXT;
ALTER TABLE account_deletions ADD COLUMN notice_transport TEXT;
ALTER TABLE account_deletions ADD COLUMN notice_claimed_at INTEGER;
ALTER TABLE account_deletions ADD COLUMN notice_unknown_at INTEGER;
ALTER TABLE account_deletions ADD COLUMN notice_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE account_deletions ADD COLUMN notice_due_at INTEGER;

CREATE INDEX IF NOT EXISTS account_deletions_notice_due ON account_deletions (notice_due_at)
  WHERE notice_state IN ('owed', 'sending');
