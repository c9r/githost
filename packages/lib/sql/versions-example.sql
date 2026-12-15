-- The versions convention (program design/lib.md, "Versions"; src/versions.ts), for an aspect
-- named "example". An aspect that keeps prior versions copies this into its own migrations as
-- <aspect>_versions, with exactly these columns. lib's workerd tests apply it as written.
CREATE TABLE example_versions (
  thing_id   TEXT    NOT NULL,  -- the aspect's own id for the thing, as text
  version    INTEGER NOT NULL,  -- 1, 2, ... per thing, never reused
  prior      TEXT    NOT NULL,  -- the value before this change, as the aspect's own JSON
  bytes      INTEGER NOT NULL,  -- the length of prior in UTF-8 bytes, for the payer's usage
  actor      INTEGER,           -- the principal id; NULL for the Domain's own alarm work
  reason     TEXT    NOT NULL,  -- "edit", "delete", "restore v3", ...
  at         INTEGER NOT NULL,  -- ms
  kept_until INTEGER NOT NULL,  -- at + RESTORE_WINDOW_MS
  PRIMARY KEY (thing_id, version)
) WITHOUT ROWID;
CREATE INDEX example_versions_kept ON example_versions (kept_until);
