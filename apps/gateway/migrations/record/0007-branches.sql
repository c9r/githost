-- The issue index reads a project's issues from its branch (`project/{name}`) when it has one,
-- and a folder's README is its description, never a card (src/repo/record.ts, docs/api/record.md
-- "The board"). `branch` names the branch a row was read from (NULL: the default branch).
-- Both tables gain the same column in the same order: a rebuild swaps one into the other whole.
ALTER TABLE record_issues ADD COLUMN branch TEXT;
ALTER TABLE record_issues_next ADD COLUMN branch TEXT;
-- Rows from before hold READMEs as issues and every project's issues from the default branch: the
-- next record pass rebuilds the index.
DELETE FROM meta WHERE k = 'issues_sig';
