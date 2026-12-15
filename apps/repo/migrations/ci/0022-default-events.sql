-- The ci aspect, version 22: the events that run the default branch's workflows (`schedule`,
-- `issues`, `issue_comment`), and a workflow disabled.

-- What the default branch's workflow files listen for, as ci/learn last read them: a workflow's
-- `types` for an event (JSON), null for every one. An event nobody listens for costs one lookup.
CREATE TABLE ci_listeners (
  event TEXT NOT NULL,
  path TEXT NOT NULL,
  types TEXT,
  PRIMARY KEY (event, path)
) WITHOUT ROWID;

-- The default branch's schedules, each with its next run. `timezone` is '' for UTC. Its actor is who
-- last changed it, as GitHub's; `next_at` is null while its workflow is disabled, or when no date it
-- names ever comes.
CREATE TABLE ci_schedules (
  path TEXT NOT NULL,
  cron TEXT NOT NULL,
  timezone TEXT NOT NULL,
  actor_id INTEGER NOT NULL,
  actor_owner_id INTEGER,
  -- The push that set it (acts), and every run it makes.
  act INTEGER NOT NULL,
  next_at INTEGER,
  PRIMARY KEY (path, cron, timezone)
) WITHOUT ROWID;
CREATE INDEX ci_schedules_due ON ci_schedules (next_at) WHERE next_at IS NOT NULL;

-- One row: the commit the two tables above were read at; who last moved the default branch (null for
-- a job, or no one), whose its new schedules are; 1 in a fork until its parent's workflows are read;
-- when a person or an agent last did something here (to the day); when the one queued ci/schedule is due.
CREATE TABLE ci_default_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  learned TEXT,
  moved_by INTEGER,
  moved_by_owner INTEGER,
  inherited INTEGER NOT NULL DEFAULT 0,
  active_at INTEGER,
  armed INTEGER
);
INSERT INTO ci_default_state (id) VALUES (1);

-- GitHub's other reasons a workflow is disabled: a schedule in a public repository nobody has
-- touched for 60 days, and one a fork brought with it.
CREATE TABLE ci_workflows_22 (
  workflow_id INTEGER PRIMARY KEY AUTOINCREMENT,
  path TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'active'
    CHECK (state IN ('active', 'disabled_manually', 'disabled_inactivity', 'disabled_fork')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
INSERT INTO ci_workflows_22 (workflow_id, path, name, state, created_at, updated_at)
  SELECT workflow_id, path, name, state, created_at, updated_at FROM ci_workflows;
DROP TABLE ci_workflows;
ALTER TABLE ci_workflows_22 RENAME TO ci_workflows;
