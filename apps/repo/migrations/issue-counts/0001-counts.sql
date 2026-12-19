-- An issue's comment and sub-issue counts, kept on its row as GitHub reports them (comments;
-- sub_issues_summary's total and completed), so a read of the row counts nothing. They're set in the
-- update a comment or sub-issue change already makes (issues-sql.ts update, setParent). The backfill
-- counts each issue's own rows once: work bounded by this object's own rows.
ALTER TABLE issues ADD COLUMN comments INTEGER NOT NULL DEFAULT 0;
ALTER TABLE issues ADD COLUMN sub_total INTEGER NOT NULL DEFAULT 0;
ALTER TABLE issues ADD COLUMN sub_closed INTEGER NOT NULL DEFAULT 0;
UPDATE issues SET
  comments = (SELECT COUNT(*) FROM issue_comments c WHERE c.number = issues.number AND c.deleted_at IS NULL),
  sub_total = (SELECT COUNT(*) FROM issues s WHERE s.parent = issues.number),
  sub_closed = (SELECT COUNT(*) FROM issues s WHERE s.parent = issues.number AND s.state = 'closed')
WHERE EXISTS (SELECT 1 FROM issue_comments c WHERE c.number = issues.number)
   OR EXISTS (SELECT 1 FROM issues s WHERE s.parent = issues.number);
