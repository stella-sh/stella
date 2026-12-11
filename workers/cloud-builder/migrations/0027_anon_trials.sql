CREATE TABLE anon_trials (
  device_key_hash TEXT PRIMARY KEY,
  started_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  ip_hash TEXT NOT NULL,
  network_class TEXT NOT NULL,
  spent_micro_cents INTEGER NOT NULL DEFAULT 0,
  requests INTEGER NOT NULL DEFAULT 0,
  last_used_at INTEGER
);

CREATE INDEX anon_trials_ip ON anon_trials (ip_hash, started_at);

CREATE TABLE anon_trial_usage (
  id TEXT PRIMARY KEY,
  device_key_hash TEXT NOT NULL,
  charged_micro_cents INTEGER NOT NULL,
  provider_cost_micro_cents INTEGER NOT NULL,
  model TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX anon_trial_usage_created ON anon_trial_usage (created_at);

CREATE TABLE anon_trial_totals (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  provider_cost_micro_cents INTEGER NOT NULL DEFAULT 0,
  trials INTEGER NOT NULL DEFAULT 0,
  alerted_at INTEGER,
  alert_attempts INTEGER NOT NULL DEFAULT 0
);

INSERT INTO anon_trial_totals (id) VALUES (1);
