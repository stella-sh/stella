-- One active owner per installation/token, including across account switches. A
-- sign-out, revocation, session sweep or account deletion removes the address.
CREATE TABLE mobile_call_tokens (
  session_id TEXT PRIMARY KEY REFERENCES "session"(id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  address_enc TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(owner_id, device_id)
);
CREATE INDEX mobile_call_tokens_owner ON mobile_call_tokens(owner_id, updated_at DESC);
