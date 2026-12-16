-- Annotations expire as a log does: the repository's retention after the last of them were stored, by
-- this object's clock (retention/retention-ops.ts deletes them, a page a step). completed_at is what
-- the caller says, so it isn't counted from.
ALTER TABLE ci_checks ADD COLUMN annotations_at INTEGER;
-- When they began to go. The count stays, so a read says they expired, and a retention lengthened
-- since doesn't promise them. Annotations stored after that begin again.
ALTER TABLE ci_checks ADD COLUMN annotations_gone_at INTEGER;
