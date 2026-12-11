CREATE TABLE provider_usage (
  provider TEXT NOT NULL,
  at INTEGER NOT NULL,
  usage_usd REAL NOT NULL,
  PRIMARY KEY (provider, at)
);
