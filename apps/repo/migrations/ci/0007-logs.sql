-- Job logs (ci-logs-ops.ts): a job's log is stored whole in the engine's bucket, at
-- `ci/<repo>/logs/<job id>`, once its runner uploads it. The row keeps its size and when it was
-- stored, which is all a read needs to bound its ranges and to say when the log expires.
ALTER TABLE ci_checks ADD COLUMN log_bytes INTEGER;
ALTER TABLE ci_checks ADD COLUMN log_at INTEGER;
