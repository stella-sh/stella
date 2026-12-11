ALTER TABLE account_deletions ADD COLUMN request_id TEXT;
UPDATE account_deletions SET request_id = lower(hex(randomblob(16))) WHERE request_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS account_deletions_request ON account_deletions (request_id);
