ALTER TABLE slack_installations ADD COLUMN setup_owner_id TEXT;

UPDATE slack_installations SET setup_owner_id = owner_id;
