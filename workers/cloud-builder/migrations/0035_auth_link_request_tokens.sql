-- Sign-in credentials issued for one app sign-in request (src/auth/handoff.ts): an email link's
-- token when the link is sent, or a browser sign-in's one-time token when it heads to the
-- request's verify page. identity is the request's own (its email, or desktop-social:<provider>)
-- and user_id the account a one-time token signs in. Completing a request needs its credential
-- here, with the same flow and identity.
CREATE TABLE IF NOT EXISTS auth_link_request_tokens (
  token_hash TEXT PRIMARY KEY,
  request_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  identity TEXT NOT NULL,
  user_id TEXT,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS auth_link_request_tokens_expires ON auth_link_request_tokens (expires_at);
