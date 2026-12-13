-- Comments (shape C, src/repo/record.ts, docs/api/record.md "Conversations"): a `*.md` directly in
-- `<dir>/<slug>/` beside the issue file `<dir>/<slug>.md` is a comment on it, a row of kind
-- 'comment' whose `issue` names the issue's path. Its body is kept as an issue's and a decision's
-- are, and the commit that added it in asked_sha, asked_at and asked_author, as for an issue.
-- Both tables gain the same column in the same order: a rebuild swaps one into the other whole.
ALTER TABLE record_issues ADD COLUMN issue TEXT;
ALTER TABLE record_issues_next ADD COLUMN issue TEXT;
-- A conversation's page, and a card's count, read an issue's comments in path order.
CREATE INDEX record_issues_issue ON record_issues (issue, path);
-- Rows from before hold comment files as issues, and issues without their body: the next record
-- pass rebuilds the index.
DELETE FROM meta WHERE k = 'issues_sig';
