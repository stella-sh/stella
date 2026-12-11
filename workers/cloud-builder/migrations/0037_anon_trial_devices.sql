-- One trial per computer: a reinstall's device key joins the trial that holds its computer's
-- machine hash, so every install shares one allowance, one gateway ledger and one expiry.
CREATE TABLE anon_trial_devices (
  device_key_hash TEXT PRIMARY KEY,
  trial_key TEXT NOT NULL,
  ip_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX anon_trial_devices_ip ON anon_trial_devices (ip_hash, created_at);

-- Rows 0036 started by copying an earlier install's spend join that computer's first trial,
-- which takes the most any of them spent.
INSERT INTO anon_trial_devices (device_key_hash, trial_key, ip_hash, created_at)
SELECT later.device_key_hash, first.device_key_hash, later.ip_hash, later.started_at
FROM anon_trials later
JOIN anon_trials first ON first.device_key_hash = (
  SELECT t.device_key_hash FROM anon_trials t WHERE t.machine_hash = later.machine_hash
  ORDER BY t.started_at, t.device_key_hash LIMIT 1
)
WHERE later.machine_hash IS NOT NULL AND later.device_key_hash <> first.device_key_hash;

UPDATE anon_trials SET spent_micro_cents = (
  SELECT MAX(t.spent_micro_cents) FROM anon_trials t WHERE t.machine_hash = anon_trials.machine_hash
)
WHERE device_key_hash IN (SELECT trial_key FROM anon_trial_devices);

UPDATE anon_trials SET machine_hash = NULL
WHERE device_key_hash IN (SELECT device_key_hash FROM anon_trial_devices);

DROP INDEX anon_trials_machine;

CREATE UNIQUE INDEX anon_trials_machine ON anon_trials (machine_hash);
