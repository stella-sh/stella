-- One signed-out trial per computer: a reinstall (a new device key) carries on its computer's allowance.
ALTER TABLE anon_trials ADD COLUMN machine_hash TEXT;

CREATE INDEX anon_trials_machine ON anon_trials (machine_hash);
