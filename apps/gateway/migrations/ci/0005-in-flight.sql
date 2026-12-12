-- At most CI_MAX_INFLIGHT_DISPATCHES dispatches of one repository are in flight at once (default
-- 20; src/ci/store.ts inFlight, docs/CI.md "Limits"); the rest wait as pending, as on GitHub.
-- `sent_at`: when the runner took the dispatch, so one whose runner registered no run (no
-- workflow matched) stops counting soon after. ci_runs_dispatch: a dispatch's runs, by status.
ALTER TABLE ci_dispatches ADD COLUMN sent_at INTEGER;
CREATE INDEX IF NOT EXISTS ci_runs_dispatch ON ci_runs(dispatch_id, status);
