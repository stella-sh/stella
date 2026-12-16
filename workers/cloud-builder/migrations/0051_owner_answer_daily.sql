CREATE TABLE owner_answer_daily (
  owner_id TEXT NOT NULL,
  day TEXT NOT NULL,
  engines TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (owner_id, day)
);

CREATE INDEX owner_answer_daily_day ON owner_answer_daily (day);
