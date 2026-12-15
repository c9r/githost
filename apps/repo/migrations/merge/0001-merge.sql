-- The merge aspect: what the engine computed for a pull's (head, base tip), auto-merge, the
-- coalescing mark for merge/compute, prior versions, and the retention sweep's mark.

-- Mergeability and code owners at one (head, base tip). Replaced on every compute; the gate reads
-- it only while both still match.
CREATE TABLE merge_checks (
  number INTEGER PRIMARY KEY,
  head_oid TEXT NOT NULL,
  tip_oid TEXT NOT NULL,
  methods TEXT NOT NULL,
  owners TEXT,
  at INTEGER NOT NULL
);

-- Auto-merge, while it's on: the pull merges as its enabler once the gate clears.
CREATE TABLE auto_merge (
  number INTEGER PRIMARY KEY,
  method TEXT NOT NULL CHECK (method IN ('merge', 'squash', 'rebase')),
  commit_title TEXT,
  commit_message TEXT,
  enabled_by_id INTEGER NOT NULL,
  enabled_by_owner_id INTEGER,
  -- The act that turned it on (acts): it merges as that.
  act INTEGER NOT NULL,
  enabled_at INTEGER NOT NULL
);

-- merge/compute's mark: a pull with a compute queued. A cause enqueues only when it inserts the row;
-- the receiver deletes it before it calls the engine, so a cause meanwhile queues another.
CREATE TABLE merge_compute (
  number INTEGER PRIMARY KEY,
  at INTEGER NOT NULL
);

-- merge/auto's mark, the same way: a pull with an auto-merge attempt queued.
CREATE TABLE merge_attempt (
  number INTEGER PRIMARY KEY,
  at INTEGER NOT NULL
);

CREATE TABLE merge_versions (
  thing_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  prior TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  actor INTEGER,
  reason TEXT NOT NULL,
  at INTEGER NOT NULL,
  kept_until INTEGER NOT NULL,
  PRIMARY KEY (thing_id, version)
) WITHOUT ROWID;
CREATE INDEX merge_versions_kept ON merge_versions (kept_until);

CREATE TABLE merge_sweep (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  due INTEGER
);
INSERT INTO merge_sweep (one, due) VALUES (1, NULL);

-- Open pull requests by base: what merge/base pages when a base moves, without scanning closed
-- ones. Kept by opening, reopening and rebasing; a closed or merged pull is dropped by the page
-- that finds it (or by MergeOps.closed and MergeOps.merged).
CREATE TABLE merge_open (
  number INTEGER PRIMARY KEY,
  base_ref TEXT NOT NULL
);
CREATE INDEX merge_open_base ON merge_open (base_ref, number);
