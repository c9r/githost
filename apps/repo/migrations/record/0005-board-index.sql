-- A project's issue files, a range of paths under it (the board's read, which forces this index).
-- Also in 0002, which gained it after some objects had applied 0002 without it: here for those.
CREATE INDEX IF NOT EXISTS record_files_kind_path ON record_files (kind, path);
