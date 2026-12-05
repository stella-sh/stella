CREATE TABLE site_guide_conversations (
  id TEXT PRIMARY KEY,
  started_at INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  page TEXT,
  requests INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX site_guide_conversations_started ON site_guide_conversations (started_at);

CREATE TABLE site_guide_requests (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  ip_hash TEXT,
  question TEXT,
  answer TEXT,
  tool_calls TEXT,
  status INTEGER,
  duration_ms INTEGER,
  input_tokens INTEGER,
  cached_tokens INTEGER,
  output_tokens INTEGER,
  provider_cost_micro_cents INTEGER,
  cost_settled INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX site_guide_requests_ip ON site_guide_requests (ip_hash, created_at);
CREATE INDEX site_guide_requests_conversation ON site_guide_requests (conversation_id, created_at);
CREATE INDEX site_guide_requests_created ON site_guide_requests (created_at);
