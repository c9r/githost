-- What the agent's home was last told stopped it (session-ops.ts stoppedOf, as JSON): null while
-- nothing it didn't choose stops it. heldAt: since when something waits for it that the budget it
-- spends from, spent, keeps it from waking for; null when none does, or once it has run again.
ALTER TABLE SessionState ADD COLUMN stopped TEXT;
ALTER TABLE SessionState ADD COLUMN heldAt INTEGER;
