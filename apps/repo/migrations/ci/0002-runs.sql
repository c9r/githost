-- The ci aspect's workflows and runs (design/repo.md, ci). A run's jobs are ci_checks rows of kind
-- `job`, with its run_id and attempt. Dispatch, concurrency, artifacts and caches join in their own
-- migrations.

-- A workflow file the repository has run: registered the first time a run is made from it.
CREATE TABLE ci_workflows (
  workflow_id INTEGER PRIMARY KEY AUTOINCREMENT,
  path TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'disabled_manually')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- A workflow run. `attempt` is its latest; each attempt's jobs keep their own attempt number.
-- `pulls` is a JSON array of the pull numbers whose head it ran at.
CREATE TABLE ci_runs (
  run_id INTEGER PRIMARY KEY AUTOINCREMENT,
  workflow_id INTEGER NOT NULL,
  run_number INTEGER NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 1,
  title TEXT,
  event TEXT NOT NULL,
  head_oid TEXT NOT NULL,
  head_branch TEXT,
  actor_id INTEGER NOT NULL,
  actor_owner_id INTEGER,
  triggering_actor_id INTEGER NOT NULL,
  triggering_actor_owner_id INTEGER,
  -- What set its latest attempt going (acts): a re-run's is caused by the attempt's before it.
  act INTEGER NOT NULL,
  status TEXT NOT NULL,
  conclusion TEXT,
  suite_id INTEGER NOT NULL,
  cancel_requested INTEGER NOT NULL DEFAULT 0,
  approved_by_id INTEGER,
  approved_by_owner_id INTEGER,
  approved_at INTEGER,
  -- Why its latest attempt's jobs get no secrets and a read-only token, as its page says it.
  no_secrets TEXT,
  pulls TEXT NOT NULL DEFAULT '[]',
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  started_at INTEGER NOT NULL,
  UNIQUE (workflow_id, run_number)
);
-- The runs list is newest first, filtered by at most one of these keys at a time through its index
-- (CiSql.selectRuns): each filter's page is one index range, and the others filter a bounded window.
CREATE INDEX ci_runs_workflow ON ci_runs (workflow_id, run_id);
CREATE INDEX ci_runs_branch ON ci_runs (head_branch, run_id);
CREATE INDEX ci_runs_event ON ci_runs (event, run_id);
CREATE INDEX ci_runs_status ON ci_runs (status, run_id);
CREATE INDEX ci_runs_conclusion ON ci_runs (conclusion, run_id);
CREATE INDEX ci_runs_head ON ci_runs (head_oid, run_id);

-- A run's jobs, by attempt, in the order they were made.
CREATE INDEX ci_checks_run ON ci_checks (run_id, attempt, check_id);
