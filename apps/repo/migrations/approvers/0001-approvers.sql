-- The approvers aspect: whom a run held for approval told (JSON account ids), kept on ci's row of it,
-- so its approval tells the same people that it no longer waits for them. Null for a run that never
-- waited.
ALTER TABLE ci_runs ADD COLUMN approvers TEXT;
