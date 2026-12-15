-- The ci aspect's registrations (design/repo.md, ci): a run the runner registered for a dispatch's
-- workflow, once. Registering the same (dispatch, workflow) again answers the same run, so a runner
-- that retries makes no second one.
CREATE TABLE ci_registrations (
  dispatch_id TEXT NOT NULL,
  workflow_path TEXT NOT NULL,
  run_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (dispatch_id, workflow_path)
) WITHOUT ROWID;

-- The run's actor is an account and, for an agent, its owner: both recorded with the dispatch.
ALTER TABLE ci_dispatches ADD COLUMN actor_owner_id INTEGER;
