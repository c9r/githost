-- Retention (docs/RETENTION.md, src/ci/retention.ts).
-- When a check run's log and annotations expired (its completed_at past the repository's log
-- retention, 90 days unless shortened); null while they're kept. The pass reads unexpired
-- completed check runs oldest first through ci_checks_age.
ALTER TABLE ci_checks ADD COLUMN expired_at INTEGER;
CREATE INDEX IF NOT EXISTS ci_checks_age ON ci_checks(completed_at) WHERE expired_at IS NULL AND completed_at IS NOT NULL;
-- Artifact rows go 90 days after they ended: expired or failed ones from expires_at, deleted ones
-- from updated_at (when they were deleted).
CREATE INDEX IF NOT EXISTS ci_artifacts_gone ON ci_artifacts(CASE status WHEN 'deleted' THEN updated_at ELSE expires_at END) WHERE status IN ('expired', 'failed', 'deleted');
-- When a cache entry was evicted or deleted. Earlier ones count from when they were last used.
ALTER TABLE ci_caches ADD COLUMN deleted_at INTEGER;
UPDATE ci_caches SET deleted_at = accessed_at WHERE status = 'deleted';
CREATE INDEX IF NOT EXISTS ci_caches_gone ON ci_caches(deleted_at) WHERE status = 'deleted';
