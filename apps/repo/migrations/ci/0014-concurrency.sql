-- The ci aspect, version 14: `concurrency:` groups (ci-concurrency-ops.ts). A group is held by at
-- most one running and one pending run or job, per repository, case-insensitive, shared by runs and
-- jobs. A row is a run's place (kind 'run', id its run id) or a job's (kind 'job', id its check id);
-- `cancel` marks a running one a newer arrival with cancel-in-progress replaced. Rows of finished
-- runs and jobs are dropped when their group is next looked at.
CREATE TABLE ci_concurrency (
  kind TEXT NOT NULL,
  id INTEGER NOT NULL,
  run_id INTEGER NOT NULL,
  grp TEXT NOT NULL,
  label TEXT NOT NULL,
  state TEXT NOT NULL,
  cancel INTEGER NOT NULL DEFAULT 0,
  at INTEGER NOT NULL,
  PRIMARY KEY (kind, id)
);
CREATE INDEX ci_concurrency_grp ON ci_concurrency (grp, state);
