-- The pulls aspect, version 3: the accounts that delegated a review, when it was given through a
-- decision (src/decisions).
ALTER TABLE reviews ADD COLUMN delegated_by TEXT NOT NULL DEFAULT '[]';
