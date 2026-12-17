-- The ci aspect, version 18: a dispatch's runs as queued the moment it's admitted, before any runner
-- takes it (GitHub's: a push's runs are queued as it lands). For each workflow the dispatch will
-- start, as far as the Repo can tell from the files at its commit, a placeholder run; the runner's
-- registration of that workflow adopts it, and the runner's settled list drops the ones it won't
-- start (a `paths:` filter the Repo can't judge).
CREATE TABLE ci_placeholders (
  dispatch_id TEXT NOT NULL,
  workflow_path TEXT NOT NULL,
  run_id INTEGER NOT NULL UNIQUE,
  PRIMARY KEY (dispatch_id, workflow_path)
) WITHOUT ROWID;

-- Whether the dispatch's placeholders were made (once, on its first admitted try).
ALTER TABLE ci_dispatches ADD COLUMN placed INTEGER NOT NULL DEFAULT 0;

-- A placeholder the runner won't start is the only run ever deleted: its counts go with it.
CREATE TRIGGER ci_run_counts_ad AFTER DELETE ON ci_runs BEGIN
  UPDATE ci_run_counts SET n = n - 1 WHERE (dim = '' AND value = '')
    OR (dim = 'workflow' AND value = CAST(old.workflow_id AS TEXT))
    OR (dim = 'event' AND value = old.event)
    OR (dim = 'head' AND value = old.head_oid)
    OR (dim = 'actor' AND value = CAST(old.actor_id AS TEXT))
    OR (dim = 'status' AND value = old.status)
    OR (dim = 'branch' AND value = old.head_branch)
    OR (dim = 'conclusion' AND value = old.conclusion);
END;
