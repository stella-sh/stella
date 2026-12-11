CREATE TABLE social_profiles (
  person_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL UNIQUE,
  handle TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  bio TEXT NOT NULL DEFAULT '',
  picture_key TEXT,
  request_policy TEXT NOT NULL DEFAULT 'everyone',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE social_handle_holds (
  handle TEXT PRIMARY KEY,
  person_id TEXT NOT NULL,
  until INTEGER NOT NULL
);

CREATE TABLE social_invites (
  code TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  target TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  max_uses INTEGER,
  uses INTEGER NOT NULL DEFAULT 0,
  revoked_at INTEGER
);
CREATE INDEX social_invites_target ON social_invites (target, created_at);

CREATE TABLE social_reports (
  id TEXT PRIMARY KEY,
  reporter_person TEXT NOT NULL,
  reporter_owner TEXT NOT NULL,
  target_kind TEXT NOT NULL,
  target_person TEXT,
  target_owner TEXT,
  conversation_id TEXT,
  seq INTEGER,
  community_id TEXT,
  reason TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  snapshot TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'open',
  created_at INTEGER NOT NULL,
  reviewed_at INTEGER,
  notified_at INTEGER,
  notify_attempts INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX social_reports_target ON social_reports (target_owner, created_at);
CREATE INDEX social_reports_status ON social_reports (status, created_at);

CREATE TABLE social_moderation (
  owner_id TEXT PRIMARY KEY,
  standing TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL,
  reviewed_at INTEGER
);