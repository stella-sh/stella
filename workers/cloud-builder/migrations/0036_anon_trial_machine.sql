ALTER TABLE anon_trials ADD COLUMN machine_hash TEXT;

CREATE INDEX anon_trials_machine ON anon_trials (machine_hash);
