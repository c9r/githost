-- The ci aspect, version 21: annotations expire with the log, the repository's retention after their
-- check run completed (retention/retention-ops.ts deletes them, a page a step). When they began to go:
-- the count stays, so a read says they expired, and a retention lengthened since doesn't promise them.
ALTER TABLE ci_checks ADD COLUMN annotations_gone_at INTEGER;
