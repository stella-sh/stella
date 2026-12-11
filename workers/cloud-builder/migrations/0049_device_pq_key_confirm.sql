-- A device's hybrid key pin is tentative until the device proves with it again after
-- DEVICE_PQ_PIN_CONFIRM_AFTER_MS. Until then a classical proof from the same Ed25519 key
-- (a rollback to a build without hybrid keys) releases the pin instead of locking the
-- computer out. Existing pins start tentative and confirm on their next hybrid proof.
ALTER TABLE device_pq_keys ADD COLUMN confirmed_at INTEGER;