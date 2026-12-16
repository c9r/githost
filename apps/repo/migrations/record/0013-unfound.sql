-- Issue and comment files on the default branch the record has no adding commit for: a rebuild's
-- walk is bounded, so in a long history it misses the oldest. Each pass seeks a few of them in all of
-- history (record-ops applyFound), in path order from where the last left off.
CREATE INDEX record_files_unfound ON record_files (path)
WHERE added_at IS NULL AND kind IN ('issue', 'comment') AND branch IS NULL;
