-- Per-owner daily attempt outcomes copied from each owner DO's billing_outcome_daily
-- (src/owner-store/domains/billing-costs.ts): media, read-aloud, dictation and live
-- voice attempts by outcome, who ended them (user, client, provider, stella, limit),
-- a short reason code and the platform the request came from (desktop, phone, web,
-- cloud). Empty strings where an older entry has none. Rows hold running totals, so
-- the export upserts them whole and replays are harmless. Money is micro-cents.
CREATE TABLE owner_outcome_daily (
  owner_id TEXT NOT NULL,
  day TEXT NOT NULL,
  category TEXT NOT NULL,
  provider TEXT NOT NULL,
  sku TEXT NOT NULL,
  outcome TEXT NOT NULL,
  ended_by TEXT NOT NULL,
  reason TEXT NOT NULL,
  platform TEXT NOT NULL,
  attempts INTEGER NOT NULL,
  charged INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (owner_id, day, category, provider, sku, outcome, ended_by, reason, platform)
);

CREATE INDEX owner_outcome_daily_day ON owner_outcome_daily (day);
