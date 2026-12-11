-- Past 90 days a check run's output.text and steps move to R2, `ci/<key>/checks/<id>.json`
-- (src/ci/retention.ts, docs/RETENTION.md); the row keeps name, title, summary, conclusion and
-- times. `archived_at`: when they moved, null while they're in the row. The pass reads completed
-- check runs not yet archived oldest first through ci_checks_unarchived.
ALTER TABLE ci_checks ADD COLUMN archived_at INTEGER;
CREATE INDEX IF NOT EXISTS ci_checks_unarchived ON ci_checks(completed_at, id) WHERE archived_at IS NULL AND completed_at IS NOT NULL;
