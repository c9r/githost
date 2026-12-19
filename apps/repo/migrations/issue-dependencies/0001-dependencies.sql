-- Issue dependencies (GitHub's): issue `blocking` blocks issue `blocked`, both in this repository
-- (issues-deps.ts). An issue has at most Issues.MAX_DEPENDENCIES each way.
CREATE TABLE issue_dependencies (
  blocked INTEGER NOT NULL,
  blocking INTEGER NOT NULL,
  added_at INTEGER NOT NULL,
  PRIMARY KEY (blocked, blocking)
) WITHOUT ROWID;
CREATE INDEX issue_dependencies_blocking ON issue_dependencies (blocking, blocked);
-- GitHub's issue_dependencies_summary, kept on the row so a list's read counts nothing: the open
-- issues that block it and all that do, and the open issues it blocks and all it does.
ALTER TABLE issues ADD COLUMN blocked_by_open INTEGER NOT NULL DEFAULT 0;
ALTER TABLE issues ADD COLUMN blocked_by_total INTEGER NOT NULL DEFAULT 0;
ALTER TABLE issues ADD COLUMN blocking_open INTEGER NOT NULL DEFAULT 0;
ALTER TABLE issues ADD COLUMN blocking_total INTEGER NOT NULL DEFAULT 0;
