-- The claim holding a single-use code and the device receipt it fills carry one generation
-- (src/selfhost/pairing.ts): a takeover moves both together, and finishing, undoing or
-- resetting a claim only touches rows that still carry its own.
ALTER TABLE device_pairings ADD COLUMN claim_id TEXT;
ALTER TABLE device_pairing_receipts ADD COLUMN claim_id TEXT;
