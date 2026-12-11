CREATE TABLE IF NOT EXISTS auth_link_request_tokens (
  token_hash TEXT PRIMARY KEY,
  request_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  identity TEXT NOT NULL,
  user_id TEXT,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS auth_link_request_tokens_expires ON auth_link_request_tokens (expires_at);
