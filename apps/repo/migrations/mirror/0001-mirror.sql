-- The mirror aspect, version 1: where this repository is mirrored, one row (program
-- projects/keys/notebooks/mirror.md). githost's own push of the default branch and v* tags to
-- `https://<host>/<path>.git` with the saved key named `key_name`, given to the mirror.
--
-- `set_by`: the person who set it up. `due_at`: a push wanted by then (null: none); the pack job that
-- pushes is pack_jobs' `mirror`, one at a time with the others. `last_*`: the last push's end.
CREATE TABLE mirror (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  host TEXT NOT NULL,
  path TEXT NOT NULL,
  key_name TEXT NOT NULL,
  set_by INTEGER NOT NULL,
  set_at INTEGER NOT NULL,
  due_at INTEGER,
  last_at INTEGER,
  last_sha TEXT,
  last_ok INTEGER,
  last_bytes INTEGER,
  last_ms INTEGER,
  last_error TEXT,
  last_refs TEXT
);
