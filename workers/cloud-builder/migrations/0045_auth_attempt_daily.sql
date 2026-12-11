CREATE TABLE auth_attempt_daily (
  day TEXT NOT NULL,
  flow TEXT NOT NULL,
  step TEXT NOT NULL,
  attempts INTEGER NOT NULL,
  PRIMARY KEY (day, flow, step)
);
