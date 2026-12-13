-- An issue's parent (planning DIRECTION §3; docs/api/record.md "Parents and children"): the issue
-- an issue names in its parent key (`parent:`, or the schema's x-githost name for it), resolved
-- like a Markdown link from the file, kept per row so a parent's children are one indexed read and
-- its subtree a recursive one. NULL: no parent named, or a value that names no Markdown file.
-- Both tables gain the same column in the same order: a rebuild swaps one into the other whole.
ALTER TABLE record_issues ADD COLUMN parent TEXT;
ALTER TABLE record_issues_next ADD COLUMN parent TEXT;
CREATE INDEX record_issues_parent ON record_issues (parent);
-- Issues a push renamed (git's exact-rename case: a deleted issue and an added one with the same
-- title, front matter and body, in one diff): a child's `parent:` that names the old path is
-- dangling, and the new path is where it likely went ("update N links"). Derived: not exported.
CREATE TABLE record_renames (
  from_path TEXT PRIMARY KEY,
  to_path TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX record_renames_to ON record_renames (to_path);
-- Rows from before have no parent: the next record pass rebuilds the index.
DELETE FROM meta WHERE k = 'issues_sig';
