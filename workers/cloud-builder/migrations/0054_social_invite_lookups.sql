CREATE TABLE social_invite_lookups (
  key TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  n INTEGER NOT NULL
);
CREATE INDEX social_invite_lookups_window ON social_invite_lookups (window_start);
