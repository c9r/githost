-- The ci aspect, version 11: log retention (ci-retention-ops.ts). The repository's retention, in days
-- (GitHub's artifact-and-log-retention), one row once set; none reads as the default. A log or logs
-- ZIP is expired once its time plus the retention as it is now has passed, and ci/prune deletes the
-- expired ones' bytes from the engine's bucket, a bounded batch a step.

CREATE TABLE ci_retention (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  days INTEGER NOT NULL
);

-- When ci/prune deleted a job's log from the bucket: the row keeps log_at and log_bytes, so a read
-- still says "expired" rather than "no log", and the prune doesn't select it again.
ALTER TABLE ci_checks ADD COLUMN log_gone_at INTEGER;

-- Logs stored and not yet deleted, oldest first: a prune step's batch is one index range.
CREATE INDEX ci_checks_log_kept ON ci_checks (log_at)
  WHERE log_at IS NOT NULL AND log_gone_at IS NULL;

-- Logs ZIPs by the time they expire from (built, else started: a dead build's partial object), so
-- a prune step's batch of them is one index range too. A pruned ZIP's row is deleted.
CREATE INDEX ci_logs_zips_at ON ci_logs_zips (coalesce(built_at, started_at));

-- The one queued ci/prune: its due time, so storing a log while one is queued for no later queues
-- nothing more. The receiver clears it first.
CREATE TABLE ci_prune_armed (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  due INTEGER NOT NULL
);
