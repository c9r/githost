-- A move to asleep on its owner's Claude limit: when that resets (ms). Null otherwise.
ALTER TABLE outbox ADD COLUMN until INTEGER;
