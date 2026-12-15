-- Issue files a push moved: a diff pass that deletes one issue file and adds another with the same
-- title and body records the move, so a link to the old path can say where it went
-- (ParentRef.movedTo) and an issue can say which children still name its old path (Children.stale).
-- Recorded as the pass applies the moving commit, never found by scanning history.
CREATE TABLE record_renames (
  old_path TEXT PRIMARY KEY,
  new_path TEXT NOT NULL,
  sha TEXT NOT NULL,
  at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX record_renames_new ON record_renames (new_path, old_path);
