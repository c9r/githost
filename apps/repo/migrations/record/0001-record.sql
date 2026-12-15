-- The record aspect (record-sql.ts): a derived index of the repository's Markdown record, rebuilt
-- from git whenever it's lost, plus the little state it keeps (history, comment ids). Issue files'
-- numbers live in issue_numbers (kind 'file'), the repository's one sequence.

-- The pass's bookkeeping: gen, the index's tip and places, a rebuild's cursor, the armed compute.
CREATE TABLE record_meta (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);

-- One row: the summary the last pass computed (JSON), and the ref generation it was computed for.
CREATE TABLE record_summary (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  githost INTEGER NOT NULL,
  body TEXT NOT NULL,
  gen INTEGER NOT NULL,
  computed_at INTEGER NOT NULL
);

-- Projects (at most 500), replaced whole by each pass: the project's facts, its status document and
-- its activity (at most 20 commits), as JSON.
CREATE TABLE record_projects (
  path TEXT PRIMARY KEY,
  parent TEXT,
  last_at INTEGER,
  body TEXT NOT NULL,
  doc TEXT,
  activity TEXT NOT NULL
);
CREATE INDEX record_projects_parent ON record_projects (parent, last_at DESC);

-- Index files: issues, comments, readmes, schemas and decisions, by path. `added_sha` is the
-- commit that added the file and `changed_sha` the newest that changed it: a file is edited when
-- they differ, whatever their times say (git's are whole seconds).
CREATE TABLE record_files (
  path TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  kind TEXT NOT NULL,
  issue TEXT,
  title TEXT NOT NULL,
  front TEXT NOT NULL,
  state TEXT,
  body TEXT NOT NULL,
  body_truncated INTEGER NOT NULL,
  branch TEXT,
  diverged INTEGER NOT NULL DEFAULT 0,
  oid TEXT,
  added_sha TEXT,
  added_at INTEGER,
  added_by TEXT,
  changed_sha TEXT,
  changed_at INTEGER,
  changed_by TEXT,
  decided_sha TEXT,
  decided_at INTEGER,
  decided_by TEXT,
  known INTEGER NOT NULL DEFAULT 1,
  feedback_sha TEXT,
  feedback_at INTEGER,
  feedback_by TEXT,
  built_from TEXT NOT NULL
);
CREATE INDEX record_files_project ON record_files (kind, project, path);
CREATE INDEX record_files_issue ON record_files (issue, added_at, path) WHERE issue IS NOT NULL;

-- A rebuild's pages land here, and replace record_files whole on its last page.
CREATE TABLE record_files_next (
  path TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  kind TEXT NOT NULL,
  issue TEXT,
  title TEXT NOT NULL,
  front TEXT NOT NULL,
  state TEXT,
  body TEXT NOT NULL,
  body_truncated INTEGER NOT NULL,
  branch TEXT,
  diverged INTEGER NOT NULL DEFAULT 0,
  oid TEXT,
  added_sha TEXT,
  added_at INTEGER,
  added_by TEXT,
  changed_sha TEXT,
  changed_at INTEGER,
  changed_by TEXT,
  decided_sha TEXT,
  decided_at INTEGER,
  decided_by TEXT,
  known INTEGER NOT NULL DEFAULT 1,
  feedback_sha TEXT,
  feedback_at INTEGER,
  feedback_by TEXT,
  built_from TEXT NOT NULL
);

-- An issue file's history: the commits that changed its state, assignees, labels, rank or body, or
-- its comments; the last 50 per file. Not derived: a rebuild doesn't recover it.
CREATE TABLE record_history (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  subject TEXT NOT NULL,
  sha TEXT NOT NULL,
  at INTEGER NOT NULL,
  author TEXT NOT NULL,
  changed TEXT NOT NULL,
  body INTEGER NOT NULL,
  comments TEXT NOT NULL,
  created INTEGER NOT NULL,
  UNIQUE (subject, sha)
);
CREATE INDEX record_history_subject ON record_history (subject, seq DESC);

-- Comment files' ids, from 1,500,000,000 up (far above the database's), kept while the path lives.
CREATE TABLE record_comment_ids (
  id INTEGER PRIMARY KEY,
  path TEXT NOT NULL UNIQUE
);
