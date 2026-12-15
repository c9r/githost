-- The overlap aspect (program notebooks/overlap.md): which open work changes which paths, so two
-- agents changing one file learn of each other before either opens a pull request. Derived state,
-- rebuilt from the next push of each branch: nothing here is versioned or exported.

-- One row per (ref, path) of active work: a branch here other than the default (the merge queue's
-- groups aside), or refs/pull/<n>/head. Paths accumulate across pushes, ≤ REF_PATHS a ref, and a
-- pull request's pass replaces them with what it changes against its base (overlap_measured).
-- agent_id is who last pushed the path; owner_id that agent's person (null for a person).
CREATE TABLE branch_paths (
  ref TEXT NOT NULL,
  path TEXT NOT NULL,
  agent_id INTEGER,
  owner_id INTEGER,
  last_push_at INTEGER NOT NULL,
  PRIMARY KEY (ref, path)
) WITHOUT ROWID;
-- By path, newest push first: the reads and a fold's lookup of the other refs on its paths.
CREATE INDEX branch_paths_path ON branch_paths (path, last_push_at DESC);
CREATE INDEX branch_paths_pushed ON branch_paths (last_push_at);

-- A ref update waiting to be folded (overlap/fold), written in its transaction, so the update
-- itself does O(1) here. kind: 'push' adds its paths; 'measure' (a rewrite: a force-push, a reset)
-- asks the engine for the branch's paths against the default branch and replaces its rows with
-- them, else (refused, or `attempts` used up) folds as a push; 'replace' is a measure answered;
-- 'forget' (a branch deleted, a pull request closed) removes the ref's rows a page at a time.
-- paths and reverted are JSON lists; paths NULL: unknown (a push only marks the ref fresh).
CREATE TABLE overlap_pending (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  ref TEXT NOT NULL,
  oid TEXT NOT NULL,
  paths TEXT,
  reverted TEXT NOT NULL,
  actor INTEGER,
  actor_owner INTEGER,
  at INTEGER NOT NULL
);
CREATE INDEX overlap_pending_ref ON overlap_pending (ref);

-- The head commit a ref's open pull request was measured at against its base: a push of that
-- commit folded later adds nothing the measure left out.
CREATE TABLE overlap_measured (
  ref TEXT PRIMARY KEY,
  oid TEXT NOT NULL
) WITHOUT ROWID;

-- The paths two refs shared when they were last told of it (a < b): a notice goes once per new
-- overlap, not once per push.
CREATE TABLE overlap_seen (
  a TEXT NOT NULL,
  b TEXT NOT NULL,
  paths TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (a, b)
) WITHOUT ROWID;
CREATE INDEX overlap_seen_b ON overlap_seen (b);

-- The aspect's marks: `fold` set while an overlap/fold is queued; `sweep_due` while an
-- overlap/sweep is.
CREATE TABLE overlap_marks (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  fold INTEGER,
  sweep_due INTEGER
);
INSERT INTO overlap_marks (one, fold, sweep_due) VALUES (1, NULL, NULL);
