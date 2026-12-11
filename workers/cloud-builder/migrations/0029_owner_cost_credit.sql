ALTER TABLE owner_cost_daily ADD COLUMN from_credit INTEGER NOT NULL DEFAULT 0;

CREATE TABLE owner_billing_state (
  owner_id TEXT PRIMARY KEY,
  plan TEXT NOT NULL,
  usage_mode TEXT NOT NULL,
  subscription_status TEXT NOT NULL,
  credit_balance INTEGER NOT NULL,
  credit_purchased INTEGER NOT NULL,
  credit_granted INTEGER NOT NULL,
  credit_consumed INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
