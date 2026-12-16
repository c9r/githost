-- The principal's copy of a watch that answers once: what it waits on (`run/41`), why in their own
-- words, and when it ends unanswered. All null for a watch on paths.
ALTER TABLE watches ADD COLUMN thing TEXT;
ALTER TABLE watches ADD COLUMN why TEXT;
ALTER TABLE watches ADD COLUMN expires_at INTEGER;
