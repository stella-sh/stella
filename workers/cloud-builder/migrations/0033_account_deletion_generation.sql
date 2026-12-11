-- Each account-deletion request gets its own generation (src/auth/account-deletion.ts). The
-- sweep starts a purge, records progress and cancels only for the request it read, so a newer
-- request for the same user is never purged under an older one's deadline.
ALTER TABLE account_deletions ADD COLUMN request_id TEXT;
UPDATE account_deletions SET request_id = lower(hex(randomblob(16))) WHERE request_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS account_deletions_request ON account_deletions (request_id);
