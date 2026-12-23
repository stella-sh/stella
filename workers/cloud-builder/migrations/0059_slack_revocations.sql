CREATE TABLE slack_revocations (
  kind TEXT NOT NULL,
  ref TEXT NOT NULL,
  token_enc TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (kind, ref)
);