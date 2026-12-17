-- The roots log: each change to a value reclaim counts as a root, logged by triggers on every table
-- the root queries read (refs, kept tips, a removal's commit, pulls, the merge queue, decisions,
-- releases, made objects: each aspect's roots-log migration). Reclaim folds it into pack_roots and
-- deletes what it folded, never while a pack job runs: a job's swap reads what's logged since its
-- sync to see whether a root moved (packs/reclaim-ops.ts syncRoots). So it holds only changes since
-- the last sync.
--
-- An aspect of its own, first among those with root tables, never exported: SQLite checks every
-- trigger against the schema whenever any table is altered, so the log must exist before the first
-- trigger, and a restore, which drops and makes again the aspects it brings back, must never drop it.
CREATE TABLE pack_roots_changed (
  seq INTEGER PRIMARY KEY,
  oid TEXT NOT NULL
);
