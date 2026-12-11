CREATE TABLE IF NOT EXISTS account_deletion_sweep (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  cursor_due_at INTEGER,
  cursor_user_id TEXT,
  lease_owner TEXT,
  lease_until INTEGER
);

INSERT INTO account_deletion_sweep (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

ALTER TABLE account_deletions ADD COLUMN notice_state TEXT;
ALTER TABLE account_deletions ADD COLUMN notice_transport TEXT;
ALTER TABLE account_deletions ADD COLUMN notice_claimed_at INTEGER;
ALTER TABLE account_deletions ADD COLUMN notice_unknown_at INTEGER;
ALTER TABLE account_deletions ADD COLUMN notice_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE account_deletions ADD COLUMN notice_due_at INTEGER;

CREATE INDEX IF NOT EXISTS account_deletions_notice_due ON account_deletions (notice_due_at)
  WHERE notice_state IN ('owed', 'sending');
