-- The imports aspect, version 3: an import declares its size at its start. `declared` is that size,
-- which its parts must make exactly, and `hold` the reservation at the payer's Tenant that counts it
-- from the start: a complete hands it to its receive (null after), and an expiry releases it.
ALTER TABLE imports ADD COLUMN declared INTEGER;
ALTER TABLE imports ADD COLUMN hold TEXT;
