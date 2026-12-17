-- The ci aspect, version 20: the merge queue group a dispatch runs for, by its ref (a re-run of its
-- runs too), so a group that's rebuilt, removed or landed finds what it started in one index range
-- (CiDispatchOps.groupGone). No dispatch before this version was a group's: none was made.
ALTER TABLE ci_dispatches ADD COLUMN group_ref TEXT;
CREATE INDEX ci_dispatches_group ON ci_dispatches (group_ref) WHERE group_ref IS NOT NULL;
