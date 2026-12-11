-- Ask Stella on stella.sh: signed-out visitors' questions about Stella, kept as market research.
-- No account, name, email or IP is stored: a conversation is a random id the browser made.

CREATE TABLE site_guide_conversations (
  id TEXT PRIMARY KEY,
  started_at INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  -- The stella.sh path the chat was opened on.
  page TEXT,
  requests INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX site_guide_conversations_started ON site_guide_conversations (started_at);

-- One row per model request: the visitor's newest message when it is new, and Stella's answer.
-- ip_hash is a keyed hash used only for rate limits; the daily prune clears it after two days.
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
  -- While the request runs: its most possible cost, held against the daily cap. Then the
  -- estimate from its usage, and finally the gateway's own provider cost (cost_settled = 1).
  provider_cost_micro_cents INTEGER,
  cost_settled INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX site_guide_requests_ip ON site_guide_requests (ip_hash, created_at);
CREATE INDEX site_guide_requests_conversation ON site_guide_requests (conversation_id, created_at);
CREATE INDEX site_guide_requests_created ON site_guide_requests (created_at);
