-- A rewritten history left rows naming commits it no longer has: a diff only touches the files it
-- names, and a rebuild keeps a row's adding and changing commits wherever its walk doesn't reach
-- them (githost/program's comments after its rewrite named pre-rewrite commits). Each row's commits
-- are forgotten, so the passes seek them again in the history as it is, and forgetting the index's
-- tip makes the next pass a rebuild. From now on a forced move of the default branch does the same
-- (RecordOps.refsMoved).
UPDATE record_files SET added_sha = NULL, added_at = NULL, added_by = NULL,
  changed_sha = NULL, changed_at = NULL, changed_by = NULL;
UPDATE record_files_next SET added_sha = NULL, added_at = NULL, added_by = NULL,
  changed_sha = NULL, changed_at = NULL, changed_by = NULL;
DELETE FROM record_meta WHERE k IN ('issues_from', 'seek_idle', 'seek_after', 'seek_found');
