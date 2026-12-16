-- The ci aspect, version 23: the events that run the default branch's workflows (`schedule`,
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
-- last changed it, as GitHub's, or null for one nobody can answer for (a job pushed it), which never
-- runs; `next_at` is null then, while its workflow is disabled, or when no date it names ever comes.
CREATE TABLE ci_schedules (
  path TEXT NOT NULL,
  cron TEXT NOT NULL,
  timezone TEXT NOT NULL,
  actor_id INTEGER,
  actor_owner_id INTEGER,
  -- The push that set it (acts), and every run it makes.
  act INTEGER NOT NULL,
  next_at INTEGER,
  PRIMARY KEY (path, cron, timezone)
) WITHOUT ROWID;
CREATE INDEX ci_schedules_due ON ci_schedules (next_at) WHERE next_at IS NOT NULL;

-- One row: the commit the two tables above were read at, and the ref_log row that put it there. The
-- default branch's pushes after that row are read in order, so a schedule is its own pusher's, never a
-- later one's. `start_to`: read the branch as of that row instead, its new schedules the act
-- `start_act`'s (0 for nobody's): another branch was made the default, or its history wasn't read. 1 in a fork until its
-- parent's workflows are read; when a person or an agent last did something here (to the day); when the
-- one queued ci/schedule is due.
CREATE TABLE ci_default_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  learned TEXT,
  read_to INTEGER NOT NULL DEFAULT 0,
  start_to INTEGER,
  start_act INTEGER NOT NULL DEFAULT 0,
  inherited INTEGER NOT NULL DEFAULT 0,
  active_at INTEGER,
  armed INTEGER
);
INSERT INTO ci_default_state (id) VALUES (1);

-- GitHub's other reasons a workflow is disabled: a schedule in a public repository nobody has
-- touched for 60 days, and one a fork brought with it.
CREATE TABLE ci_workflows_23 (
  workflow_id INTEGER PRIMARY KEY AUTOINCREMENT,
  path TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'active'
    CHECK (state IN ('active', 'disabled_manually', 'disabled_inactivity', 'disabled_fork')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
INSERT INTO ci_workflows_23 (workflow_id, path, name, state, created_at, updated_at)
  SELECT workflow_id, path, name, state, created_at, updated_at FROM ci_workflows;
DROP TABLE ci_workflows;
ALTER TABLE ci_workflows_23 RENAME TO ci_workflows;
