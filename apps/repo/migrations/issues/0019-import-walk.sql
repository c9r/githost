-- An import's walk of its file's later commits (issues-import.ts `step`): the last commit walked into
-- the body, whether the walk is done, and the blocks of text others appended that became their
-- comments, which later bodies leave out (a JSON array of strings).
ALTER TABLE issue_imports ADD COLUMN walked TEXT;
ALTER TABLE issue_imports ADD COLUMN done INTEGER NOT NULL DEFAULT 0;
ALTER TABLE issue_imports ADD COLUMN peeled TEXT NOT NULL DEFAULT '[]';
