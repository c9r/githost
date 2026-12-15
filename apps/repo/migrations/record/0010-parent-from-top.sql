-- A parent named from the repository's top as well as like a link (collab-lead, 2026-12-15): a
-- `parent:` value is resolved from the file first and, when no issue is there, as the same path
-- from the top. `parent` stays the one in use, which children and subtrees key on; a value that
-- resolves two ways keeps both candidates, settled after every pass and noted write
-- (RecordSql.settleParents), so a parent that appears or goes later moves the child with it.
-- `parent_written` is the value as written, which a parent in neither place is shown as.
ALTER TABLE record_files ADD COLUMN parent_written TEXT;
ALTER TABLE record_files ADD COLUMN parent_rel TEXT;
ALTER TABLE record_files ADD COLUMN parent_top TEXT;
ALTER TABLE record_files_next ADD COLUMN parent_written TEXT;
ALTER TABLE record_files_next ADD COLUMN parent_rel TEXT;
ALTER TABLE record_files_next ADD COLUMN parent_top TEXT;
CREATE INDEX record_files_parent_top ON record_files (parent_top) WHERE parent_top IS NOT NULL;
-- Rows indexed before this have no candidates: forgetting the index's tip makes the next pass a
-- rebuild, which writes every row again.
DELETE FROM record_meta WHERE k = 'issues_from';
