-- A held handle goes back to the account that held it (an account reset gets a new person id).
ALTER TABLE social_handle_holds ADD COLUMN owner_id TEXT;
