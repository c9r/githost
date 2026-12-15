-- The ci aspect, version 8: the runs list's actor filter, and its totals kept by triggers, so GET
-- /ci/runs answers `total` from one row and never counts runs. A total is kept for the whole list
-- and for each single filter (CiRunsSql.runTotal); two filters or more have none. Runs are never
-- deleted, and only a run's status and conclusion change after it's made.

-- The runs a person or agent started, newest first (GET /ci/runs?actor=).
CREATE INDEX ci_runs_actor ON ci_runs (actor_id, run_id);

-- `dim` is the filter ('' for the whole list) and `value` its value as text.
CREATE TABLE ci_run_counts (
  dim TEXT NOT NULL,
  value TEXT NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (dim, value)
) WITHOUT ROWID;

INSERT INTO ci_run_counts (dim, value, n) SELECT '', '', count(*) FROM ci_runs;
INSERT INTO ci_run_counts (dim, value, n)
  SELECT 'workflow', CAST(workflow_id AS TEXT), count(*) FROM ci_runs GROUP BY workflow_id;
INSERT INTO ci_run_counts (dim, value, n)
  SELECT 'branch', head_branch, count(*) FROM ci_runs WHERE head_branch IS NOT NULL GROUP BY head_branch;
INSERT INTO ci_run_counts (dim, value, n)
  SELECT 'event', event, count(*) FROM ci_runs GROUP BY event;
INSERT INTO ci_run_counts (dim, value, n)
  SELECT 'head', head_oid, count(*) FROM ci_runs GROUP BY head_oid;
INSERT INTO ci_run_counts (dim, value, n)
  SELECT 'actor', CAST(actor_id AS TEXT), count(*) FROM ci_runs GROUP BY actor_id;
INSERT INTO ci_run_counts (dim, value, n)
  SELECT 'status', status, count(*) FROM ci_runs GROUP BY status;
INSERT INTO ci_run_counts (dim, value, n)
  SELECT 'conclusion', conclusion, count(*) FROM ci_runs WHERE conclusion IS NOT NULL GROUP BY conclusion;

CREATE TRIGGER ci_run_counts_ai AFTER INSERT ON ci_runs BEGIN
  INSERT INTO ci_run_counts (dim, value, n) VALUES
    ('', '', 1),
    ('workflow', CAST(new.workflow_id AS TEXT), 1),
    ('event', new.event, 1),
    ('head', new.head_oid, 1),
    ('actor', CAST(new.actor_id AS TEXT), 1),
    ('status', new.status, 1)
  ON CONFLICT (dim, value) DO UPDATE SET n = n + 1;
  INSERT INTO ci_run_counts (dim, value, n)
    SELECT 'branch', new.head_branch, 1 WHERE new.head_branch IS NOT NULL
  ON CONFLICT (dim, value) DO UPDATE SET n = n + 1;
  INSERT INTO ci_run_counts (dim, value, n)
    SELECT 'conclusion', new.conclusion, 1 WHERE new.conclusion IS NOT NULL
  ON CONFLICT (dim, value) DO UPDATE SET n = n + 1;
END;

CREATE TRIGGER ci_run_counts_status AFTER UPDATE OF status ON ci_runs
  WHEN old.status IS NOT new.status BEGIN
  UPDATE ci_run_counts SET n = n - 1 WHERE dim = 'status' AND value = old.status;
  INSERT INTO ci_run_counts (dim, value, n) VALUES ('status', new.status, 1)
  ON CONFLICT (dim, value) DO UPDATE SET n = n + 1;
END;

CREATE TRIGGER ci_run_counts_conclusion AFTER UPDATE OF conclusion ON ci_runs
  WHEN old.conclusion IS NOT new.conclusion BEGIN
  UPDATE ci_run_counts SET n = n - 1 WHERE dim = 'conclusion' AND value = old.conclusion;
  INSERT INTO ci_run_counts (dim, value, n)
    SELECT 'conclusion', new.conclusion, 1 WHERE new.conclusion IS NOT NULL
  ON CONFLICT (dim, value) DO UPDATE SET n = n + 1;
END;
