-- Re-runs (ci-control-ops.ts): a dispatch made to run a run again names it, so a run's pending
-- re-run is one index seek, and a run's first dispatch (whose body a re-run repeats) is found
-- through its registration by run.
ALTER TABLE ci_dispatches ADD COLUMN rerun_of INTEGER;
CREATE INDEX ci_dispatches_rerun ON ci_dispatches (rerun_of, created_at) WHERE rerun_of IS NOT NULL;
CREATE INDEX ci_registrations_run ON ci_registrations (run_id, created_at);
