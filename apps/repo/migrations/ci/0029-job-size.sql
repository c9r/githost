-- The ci aspect, version 29: the Container size a job's `runs-on` names (`runs-on: [githost,
-- standard-4]`), as the planner said when it was ready (crates/workflow runs_on.rs). Null: the default
-- (apps/engine runner-start.ts DEFAULT_INSTANCE).
ALTER TABLE ci_job_plans ADD COLUMN instance TEXT;
