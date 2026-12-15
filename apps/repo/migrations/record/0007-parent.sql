-- An issue file's parent: its `parent:` front key resolved, like a Markdown link from the file, to
-- a path from the root; null without one. Indexed so a file's children are read by its path, and a
-- subtree walked level by level, without scanning every issue.
ALTER TABLE record_files ADD COLUMN parent TEXT;
ALTER TABLE record_files_next ADD COLUMN parent TEXT;
CREATE INDEX record_files_parent ON record_files (parent, path) WHERE parent IS NOT NULL;
-- Rows indexed before this have no parent: forgetting the index's tip makes the next pass a
-- rebuild, page by page, which writes every row again with its parent.
DELETE FROM record_meta WHERE k = 'issues_from';
