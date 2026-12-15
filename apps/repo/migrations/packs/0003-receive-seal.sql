-- A receive remembers the claim that started it (a SHA-256 of the token) and when, so its commit
-- can present that same claim after the claim's own 60 s life: a push may take longer than that.
ALTER TABLE receives ADD COLUMN seal_hash TEXT;
ALTER TABLE receives ADD COLUMN started_at INTEGER;
