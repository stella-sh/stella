-- A handoff can outlive its routing rule and the email that selected it.
CREATE TABLE account_deliveries (
  user_id TEXT PRIMARY KEY NOT NULL REFERENCES user(id) ON DELETE CASCADE
);

-- Close the race between the auth hook's check and session creation. An
-- earlier insert instead wins the grace-period check in the deletion sweep.
CREATE TRIGGER account_deleting_no_session BEFORE INSERT ON session
WHEN EXISTS (SELECT 1 FROM account_deletions WHERE user_id = NEW.userId AND status = 'deleting')
BEGIN
  SELECT RAISE(ABORT, 'Account deletion in progress');
END;