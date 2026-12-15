-- The issue files changed last, read in order (similar issues' scan), without sorting them all.
CREATE INDEX record_files_changed ON record_files (kind, changed_at, path);
-- A project's issue files, a range of paths under it (the board's read, which forces this index).
CREATE INDEX record_files_kind_path ON record_files (kind, path);
