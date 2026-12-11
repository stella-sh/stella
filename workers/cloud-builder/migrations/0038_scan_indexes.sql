-- Expiry sweeps find only what expired, an OAuth sign-in finds its account by provider id, and a
-- Slack channel's recent top-level messages are read newest first instead of the whole channel.
CREATE INDEX IF NOT EXISTS "session_expiresAt_idx" ON "session" ("expiresAt");
CREATE INDEX IF NOT EXISTS "rateLimit_lastRequest_idx" ON "rateLimit" ("lastRequest");
CREATE INDEX IF NOT EXISTS "account_accountId_providerId_idx" ON "account" ("accountId", "providerId");
CREATE INDEX IF NOT EXISTS slack_messages_channel_recent
  ON slack_messages (team_id, channel_id, CAST(ts AS REAL) DESC)
  WHERE thread_ts IS NULL OR thread_ts = ts;
