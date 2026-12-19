-- Whether auth was told nothing listens for the agent any more (wake-ops.ts, "gone"): null while it
-- hasn't been since the last listen, when it was, or 0 where the session's runner said it slept,
-- which auth knows already.
ALTER TABLE wake ADD COLUMN gone_at INTEGER;
