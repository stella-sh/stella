CREATE TABLE IF NOT EXISTS device_pairing_receipts (
  pairing_id TEXT NOT NULL,
  proof_hash TEXT NOT NULL,
  state TEXT NOT NULL,
  session_id TEXT,
  user_id TEXT,
  token_enc TEXT,
  deliveries INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (pairing_id, proof_hash)
);
CREATE INDEX IF NOT EXISTS device_pairing_receipts_expiry ON device_pairing_receipts (expires_at);
