-- This agent's chain changed (adopted, or moved up when its creator retired): its children are told
-- their new chain a page at a time, from past rechainAfter (NULL when none runs), and each tells its
-- own. rechainGen goes up with each change, so a page told an older chain doesn't move the cursor.
ALTER TABLE TreeState ADD COLUMN rechainAfter INTEGER;
ALTER TABLE TreeState ADD COLUMN rechainGen INTEGER NOT NULL DEFAULT 0;
