-- The counts ledger: every anonymous count an install sent, kept exactly once.
-- Analytics Engine (stella_anonymous_counts) samples what it is sent and can't be
-- relied on for a single row; this table is the exact record the metrics read.
-- install: the same keyed hash as Analytics Engine's index1 (never the raw id).
-- event_id: the app's or launcher's own random ID for the count; a resend after a
-- lost reply is the same row. once_key: for counts an install sends only once
-- (first_run, setup_step:chat, day1_message:3 …), one row per install and key.
CREATE TABLE count_events (
  install TEXT NOT NULL,
  event_id TEXT NOT NULL,
  type TEXT NOT NULL,
  detail TEXT NOT NULL,
  engine TEXT NOT NULL,
  platform TEXT NOT NULL,
  release TEXT NOT NULL,
  occurred_at_ms INTEGER NOT NULL,
  received_at_ms INTEGER NOT NULL,
  value REAL,
  attempt INTEGER,
  once_key TEXT,
  startup_app_release TEXT,
  startup_engine TEXT,
  startup_termination TEXT,
  startup_phase TEXT,
  PRIMARY KEY (install, event_id)
) WITHOUT ROWID;

CREATE UNIQUE INDEX count_events_once ON count_events (install, once_key) WHERE once_key IS NOT NULL;
CREATE INDEX count_events_received ON count_events (received_at_ms);
CREATE INDEX count_events_type_occurred ON count_events (type, occurred_at_ms);
