-- Desktop sign-ins through the person's browser, as daily totals (UTC day) by step: the app started
-- one, the website approved it, the app claimed the session, or where it stopped instead
-- (src/auth/handoff.ts, AppSignInStep). auth_link_requests rows are swept within hours; these stay,
-- so a dip in sign-ups can be split into fewer tries versus tries that didn't finish. No request
-- ID, account or email is kept.
CREATE TABLE auth_attempt_daily (
  day TEXT NOT NULL,
  flow TEXT NOT NULL,
  step TEXT NOT NULL,
  attempts INTEGER NOT NULL,
  PRIMARY KEY (day, flow, step)
);
