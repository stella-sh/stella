-- The accounts that use a device, by the same hash device_pq_keys uses. An account's rows go with the account.
CREATE TABLE device_key_accounts (
  device_key_hash TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  PRIMARY KEY (device_key_hash, owner_id)
) WITHOUT ROWID;
CREATE INDEX device_key_accounts_by_owner ON device_key_accounts (owner_id);

-- When noting began. A key from before then may belong to an account that isn't noted.
CREATE TABLE device_key_notes (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  started_at INTEGER NOT NULL
);
