-- The ci aspect, version 25: each job in a container of its own, and the Repo deciding which go next
-- (ci-step-ops.ts, ci-pump-ops.ts). It planned nothing before: a dispatch's runner did.

-- What an unfinished run goes on with, from when it's registered until its last job is over: its
-- file's source and the contexts it was planned with (JSON), read again at every step. `trusted`:
-- whether its jobs may have the repository's secrets, settled once. `held`: it waits for its
-- concurrency group, so nothing of it starts.
CREATE TABLE ci_plans (
  run_id INTEGER PRIMARY KEY,
  attempt INTEGER NOT NULL,
  path TEXT NOT NULL,
  source TEXT NOT NULL,
  github TEXT NOT NULL,
  inputs TEXT NOT NULL,
  branch TEXT,
  trusted INTEGER NOT NULL,
  held INTEGER NOT NULL DEFAULT 0,
  tries INTEGER NOT NULL DEFAULT 0
);

-- A job as the planner made it, and where it is:
--   waiting    for the jobs it needs
--   group      for its concurrency group
--   place      for one of the payer's places
--   starting   it has a place, and its container is asked for until it reports
--   running    it reported
--   stopping   over, its container not yet stopped: it keeps its place until it is
--   over
-- `needs` and `secrets` are what the planner said when it was ready: the names it reads, none until
-- then, or the JSON string "all", written when the file reads them without saying which. A run's rows outlive it, cut to what a partial re-run needs of them.
CREATE TABLE ci_job_plans (
  job_id INTEGER PRIMARY KEY,
  run_id INTEGER NOT NULL,
  file_id TEXT NOT NULL,
  matrix TEXT NOT NULL,
  strategy TEXT NOT NULL,
  late INTEGER NOT NULL DEFAULT 0,
  phase TEXT NOT NULL CHECK (phase IN ('waiting', 'group', 'place', 'starting', 'running', 'stopping', 'over')),
  needs TEXT NOT NULL DEFAULT '{}',
  secrets TEXT NOT NULL DEFAULT '[]',
  continues INTEGER NOT NULL DEFAULT 0,
  outputs TEXT NOT NULL DEFAULT '{}',
  -- When it got its place; when its container was first asked for; when to ask again, or to try its
  -- stop again; when it was last heard from; when it was told to stop.
  placed_at INTEGER,
  sent_at INTEGER,
  next_at INTEGER,
  seen_at INTEGER,
  cancel_at INTEGER,
  tries INTEGER NOT NULL DEFAULT 0,
  error TEXT
);
CREATE INDEX ci_job_plans_run ON ci_job_plans (run_id, job_id);
-- The jobs the pump has something to do with: those in flight, so a walk of them is never history.
CREATE INDEX ci_job_plans_live ON ci_job_plans (phase, job_id)
  WHERE phase IN ('place', 'starting', 'running', 'stopping');

-- The one queued ci/pump's due time (null: none is), and whether the payer's Tenant was last told of
-- any job here, so it's told once more when there are none.
CREATE TABLE ci_pump (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  due INTEGER,
  told INTEGER NOT NULL DEFAULT 0
);
INSERT INTO ci_pump (id) VALUES (1);

-- A run's or a job's places by its run, let go when they're over.
CREATE INDEX ci_concurrency_run ON ci_concurrency (run_id);

-- A run is real once it's planned, so nothing stands in for it; and it's each job that's heard from.
DROP TABLE ci_placeholders;
DROP TRIGGER ci_run_counts_ad;
DROP TABLE ci_dispatch_watch;
ALTER TABLE ci_dispatches DROP COLUMN placed;
-- Being told to stop is the job's own (ci_job_plans.cancel_at).
ALTER TABLE ci_concurrency DROP COLUMN cancel;
-- Work in flight on the old path ends here, visibly: its runner's reports have nowhere to go now
-- (a shared container's dispatch routes are gone, with the secrets they returned). Its runs fail and
-- its jobs are cancelled; a re-run plans it again on this path. A dispatch not yet sent is planned.
UPDATE ci_checks SET status = 'completed', conclusion = 'cancelled',
  completed_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
  WHERE kind = 'job' AND status <> 'completed';
UPDATE ci_runs SET status = 'completed', conclusion = 'failure',
  updated_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
  WHERE status <> 'completed';
UPDATE ci_dispatches SET state = 'failed', error = 'githost changed how CI jobs run; re-run it'
  WHERE state = 'sent';
