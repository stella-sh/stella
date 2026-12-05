CREATE TABLE IF NOT EXISTS event_hooks (
  token_hash TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  schedule_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS event_hooks_owner ON event_hooks (owner_id);
