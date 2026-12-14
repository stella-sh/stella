-- Older workers still read these tables during rollout and rollback.
DELETE FROM integration_actions;
DELETE FROM integration_catalog;
