-- RunnerQueue aspect "jobs" v1 (src/runner-queue/jobs/jobs-sql.ts): the jobs githost asks of the
-- runner, and their leases. Open jobs run in seq order, one at a time per agent.
CREATE TABLE IF NOT EXISTS jobs (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  agent_id INTEGER NOT NULL,
  agent_login TEXT NOT NULL,
  session TEXT NOT NULL,
  spec TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued', 'leased', 'done')),
  lease_until INTEGER,
  tries INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  done_at INTEGER,
  result TEXT
);
CREATE INDEX IF NOT EXISTS jobs_open ON jobs (seq) WHERE state != 'done';
CREATE INDEX IF NOT EXISTS jobs_open_agent ON jobs (agent_id, seq) WHERE state != 'done';
CREATE INDEX IF NOT EXISTS jobs_open_session ON jobs (session) WHERE state != 'done';
CREATE INDEX IF NOT EXISTS jobs_done ON jobs (done_at) WHERE state = 'done';
-- The newest done_at among the done jobs retention has let go, so the page says older may be gone.
CREATE TABLE IF NOT EXISTS jobs_pruned (
  k INTEGER PRIMARY KEY CHECK (k = 1),
  before INTEGER NOT NULL
);
