-- Changes to the approved emote list (served at /api/emotes) made without a deploy: an emote
-- approved beyond the bundled defaults, or one pulled by the blocklist.
CREATE TABLE emote_overrides (
  provider TEXT NOT NULL,
  emote_id TEXT NOT NULL,
  name TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('approved', 'blocked')),
  animated INTEGER NOT NULL DEFAULT 0,
  width INTEGER NOT NULL DEFAULT 32,
  height INTEGER NOT NULL DEFAULT 32,
  note TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (provider, emote_id)
);
