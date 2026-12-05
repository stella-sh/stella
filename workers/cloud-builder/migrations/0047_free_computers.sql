CREATE TABLE free_computers (
  key_hash TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  claimed_at INTEGER NOT NULL
);
CREATE INDEX free_computers_owner ON free_computers (owner_id);
