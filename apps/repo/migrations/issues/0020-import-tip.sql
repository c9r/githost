-- The commit an import pinned when it made the issue (issues-import.ts): the tip of the branch the
-- record reads the file from, its default branch or a project's own. Every walk step reads history
-- from it, never from a tip that has moved since. Null for an import made before this.
ALTER TABLE issue_imports ADD COLUMN tip TEXT;
