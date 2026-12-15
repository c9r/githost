-- The ci aspect's checks and statuses (design/repo.md, ci): what apps, agents and workflow jobs report
-- at a commit, read by the merge gate (CiSql.checkStates) and the checks pages. Runs, workflows,
-- artifacts and caches join in their own migrations.

-- A check suite: one per creator at a commit (GitHub's one per app), grouping its check runs.
CREATE TABLE ci_suites (
  suite_id INTEGER PRIMARY KEY AUTOINCREMENT,
  head_oid TEXT NOT NULL,
  head_branch TEXT,
  creator_id INTEGER NOT NULL,
  creator_owner_id INTEGER,
  run_id INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX ci_suites_head ON ci_suites (head_oid, creator_id, suite_id);

-- A check run. kind `check`: an app's or agent's; kind `job`: a workflow's job (its run, attempt,
-- key and steps). The newest per (head, name) is the one that counts.
CREATE TABLE ci_checks (
  check_id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('check', 'job')),
  run_id INTEGER,
  attempt INTEGER,
  job_key TEXT,
  needs TEXT,
  suite_id INTEGER NOT NULL,
  head_oid TEXT NOT NULL,
  head_branch TEXT,
  name TEXT NOT NULL,
  status TEXT NOT NULL,
  conclusion TEXT,
  steps TEXT,
  started_at INTEGER,
  completed_at INTEGER,
  creator_id INTEGER NOT NULL,
  creator_owner_id INTEGER,
  details_url TEXT,
  external_id TEXT,
  output_title TEXT,
  output_summary TEXT,
  output_text TEXT,
  annotations INTEGER NOT NULL DEFAULT 0,
  annotations_dropped INTEGER NOT NULL DEFAULT 0,
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX ci_checks_head ON ci_checks (head_oid, name, check_id);
CREATE INDEX ci_checks_suite ON ci_checks (suite_id, check_id);

-- A commit status: append-only, the newest per (oid, context) counts.
CREATE TABLE ci_statuses (
  status_id INTEGER PRIMARY KEY AUTOINCREMENT,
  oid TEXT NOT NULL,
  context TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('error', 'failure', 'pending', 'success')),
  description TEXT,
  target_url TEXT,
  creator_id INTEGER NOT NULL,
  creator_owner_id INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX ci_statuses_oid ON ci_statuses (oid, context, status_id);

-- What counts at a commit, kept on every write so every read is an index walk however many times a
-- check reran or a status was posted: the newest check run per (head, name) and the newest status per
-- (oid, context), each with its rank (0 failing, 1 pending, 2 passing), so the failing come first.
CREATE TABLE ci_check_latest (
  head_oid TEXT NOT NULL,
  name TEXT NOT NULL,
  check_id INTEGER NOT NULL,
  rank INTEGER NOT NULL,
  PRIMARY KEY (head_oid, name)
) WITHOUT ROWID;
CREATE INDEX ci_check_latest_rank ON ci_check_latest (head_oid, rank, name);
CREATE TABLE ci_status_latest (
  oid TEXT NOT NULL,
  context TEXT NOT NULL,
  status_id INTEGER NOT NULL,
  rank INTEGER NOT NULL,
  PRIMARY KEY (oid, context)
) WITHOUT ROWID;
CREATE INDEX ci_status_latest_rank ON ci_status_latest (oid, rank, context);
