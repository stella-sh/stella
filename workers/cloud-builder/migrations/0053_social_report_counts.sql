ALTER TABLE social_reports ADD COLUMN counts INTEGER NOT NULL DEFAULT 1;
CREATE INDEX social_reports_reviewed ON social_reports (reviewed_at) WHERE reviewed_at IS NOT NULL;
