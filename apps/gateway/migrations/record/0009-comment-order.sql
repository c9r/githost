-- A comment's place in its conversation (src/repo/record.ts commentSort, docs/api/record.md
-- "Conversations"): its file name's date prefix (else the date of the commit that added it), then
-- that commit's time, then its path. Kept per row at index time; a conversation page's cursor is it.
-- Both tables gain the same column in the same order: a rebuild swaps one into the other whole.
ALTER TABLE record_issues ADD COLUMN sort TEXT;
ALTER TABLE record_issues_next ADD COLUMN sort TEXT;
DROP INDEX record_issues_issue;
CREATE INDEX record_issues_issue ON record_issues (issue, sort);
-- Comments from before have no sort key: the next record pass rebuilds the index.
DELETE FROM meta WHERE k = 'issues_sig';
