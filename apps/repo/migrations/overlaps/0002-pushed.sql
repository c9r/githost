-- Pushes write their branch's row (MECHANISMS.md §5): pushed_at is when its branch last moved, and
-- the synchronous reads (a push's `remote:` line, commit_files, the overlaps tool, a hook's e.work)
-- read the PAGE most recently pushed open branches through overlap_branches_pushed. The check run
-- still pages through every row by ref.
-- agent_id, owner_id: who last moved it, whom those reads name, and whose own other branches a push
-- isn't told of.
ALTER TABLE overlap_branches ADD COLUMN pushed_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE overlap_branches ADD COLUMN agent_id INTEGER;
ALTER TABLE overlap_branches ADD COLUMN owner_id INTEGER;
CREATE INDEX overlap_branches_pushed ON overlap_branches (pushed_at DESC);
-- One row once the measure of what was open before rows were kept is queued (OverlapsOps.backfill, at
-- a wake), or the repository was made since: so it's queued once.
CREATE TABLE overlaps_backfill (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  at INTEGER NOT NULL
);
