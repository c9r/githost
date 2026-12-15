-- This agent's grant was narrowed: its children are told it a page at a time, from past narrowAfter
-- (NULL when none runs), each keeping only what lies within it and telling its own. narrowGen goes up
-- with each change, and when a child arrives that was checked against an older grant, so a page told
-- before that doesn't move the cursor.
ALTER TABLE TreeState ADD COLUMN narrowAfter INTEGER;
ALTER TABLE TreeState ADD COLUMN narrowGen INTEGER NOT NULL DEFAULT 0;
