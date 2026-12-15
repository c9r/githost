-- The issue files changed last, read in order (similar issues' scan), without sorting them all.
CREATE INDEX record_files_changed ON record_files (kind, changed_at, path);
