-- A branched project's issue folder is its branch and main, unioned by path (engine record/issues.rs
-- `union`; docs/api/record.md "Issues on a project's branch"): `diverged` marks a file both sides
-- changed since they last met, read from the branch. Both tables gain the same column in the same
-- order: a rebuild swaps one into the other whole.
ALTER TABLE record_issues ADD COLUMN diverged INTEGER NOT NULL DEFAULT 0;
ALTER TABLE record_issues_next ADD COLUMN diverged INTEGER NOT NULL DEFAULT 0;
