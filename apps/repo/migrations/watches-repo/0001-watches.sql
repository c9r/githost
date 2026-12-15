-- The watches aspect, the Repo's side (the Inbox keeps the principal's copy in migrations/watches):
-- who watches which globs on which ref of this repository, the index a push is matched against, the
-- pushes waiting to ring, prior versions of changed or removed watches, and the aspect's marks.

-- A principal's watch here, by the id they name it. ref '' is the default branch, resolved when a
-- push arrives (so renaming the default branch keeps the watch on it); paths is the JSON list of
-- globs as given (normalized).
CREATE TABLE watches (
  account_id INTEGER NOT NULL,
  watch_id TEXT NOT NULL,
  ref TEXT NOT NULL,
  paths TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, watch_id)
) WITHOUT ROWID;

-- One row per glob, keyed by its literal directory prefix (the gateway's watch_globs): a changed
-- path looks up its ancestors ("", "a/", "a/b/", the path itself), so a push's match is one indexed
-- read over its changed paths plus glob tests in memory.
CREATE TABLE watch_globs (
  ref TEXT NOT NULL,
  prefix TEXT NOT NULL,
  account_id INTEGER NOT NULL,
  watch_id TEXT NOT NULL,
  glob TEXT NOT NULL,
  PRIMARY KEY (ref, prefix, account_id, watch_id, glob)
) WITHOUT ROWID;
CREATE INDEX watch_globs_watch ON watch_globs (account_id, watch_id);
CREATE INDEX watch_globs_ref_watch ON watch_globs (ref, account_id, watch_id);

-- A ref update a watch may hear, written in the update's transaction (RefsOps.apply), rung by
-- watches/ring a page at a time. watch_ref is the index key it matches ('' or the ref). paths is
-- the JSON list of changed paths, NULL while unknown (the ring step asks the engine once); oids the
-- JSON [before, after] blob ids per path when the writer knew them. cursor is the last
-- "account_id\twatch_id" rung, for the next page.
CREATE TABLE watch_pending (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  ref TEXT NOT NULL,
  watch_ref TEXT NOT NULL,
  before TEXT NOT NULL,
  after TEXT NOT NULL,
  paths TEXT,
  oids TEXT,
  truncated INTEGER NOT NULL DEFAULT 0,
  actor INTEGER,
  actor_owner INTEGER,
  at INTEGER NOT NULL,
  cursor TEXT NOT NULL DEFAULT '',
  attempts INTEGER NOT NULL DEFAULT 0
);

-- Prior versions of a watch (plat-record's Versions: lib/versions.ts): its row before a change or
-- a removal, by thing id `watch/<account_id>/<watch_id>`.
CREATE TABLE watches_versions (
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
CREATE INDEX watches_versions_kept ON watches_versions (kept_until);

-- The aspect's marks (queue.ts's convention): `ring` set while a watches/ring is queued, so a push
-- burst enqueues one; `sweep_due` set while a watches/sweep is queued.
CREATE TABLE watches_marks (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  ring INTEGER,
  sweep_due INTEGER
);
INSERT INTO watches_marks (one, ring, sweep_due) VALUES (1, NULL, NULL);
