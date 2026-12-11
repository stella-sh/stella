CREATE TABLE social_emote_pictures (
  picture_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  person_id TEXT NOT NULL,
  prompt TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  removed_at INTEGER
);
CREATE INDEX social_emote_pictures_owner ON social_emote_pictures (owner_id);

CREATE TABLE social_team_emotes (
  community_id TEXT NOT NULL,
  name TEXT NOT NULL,
  picture_id TEXT NOT NULL,
  url TEXT NOT NULL,
  added_by_person TEXT NOT NULL,
  added_by_owner TEXT NOT NULL,
  added_at INTEGER NOT NULL,
  PRIMARY KEY (community_id, name)
);
CREATE INDEX social_team_emotes_picture ON social_team_emotes (picture_id);

CREATE TABLE social_team_emote_removed (
  community_id TEXT NOT NULL,
  picture_id TEXT NOT NULL,
  removed_by TEXT NOT NULL,
  removed_at INTEGER NOT NULL,
  PRIMARY KEY (community_id, picture_id)
);