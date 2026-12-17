-- Why the agent was stopped, in the stopper's words ('' when they gave none): with who and when, the
-- stop's record.
ALTER TABLE StopMark ADD COLUMN why TEXT NOT NULL DEFAULT '';
