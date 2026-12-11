CREATE TABLE device_pq_keys (
  device_key_hash TEXT PRIMARY KEY,
  alg TEXT NOT NULL,
  public_key TEXT NOT NULL,
  bound_at INTEGER NOT NULL
);