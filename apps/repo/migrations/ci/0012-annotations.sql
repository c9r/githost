-- The ci aspect, version 12: check-run annotations (GitHub's `output.annotations`), a line of a file a
-- check run has something to say about. Appended across a check run's writes (CiOps), at most
-- MAX_PER_CHECK stored per check run; past it they're counted in ci_checks.annotations_dropped, not
-- stored. ci_checks.annotations counts the stored ones.

CREATE TABLE ci_annotations (
  annotation_id INTEGER PRIMARY KEY AUTOINCREMENT,
  check_id INTEGER NOT NULL,
  path TEXT NOT NULL,
  start_line INTEGER NOT NULL,
  end_line INTEGER NOT NULL,
  start_column INTEGER,
  end_column INTEGER,
  level TEXT NOT NULL CHECK (level IN ('notice', 'warning', 'failure')),
  title TEXT,
  message TEXT NOT NULL,
  raw_details TEXT
);

-- A check run's annotations in the order they were made: a page of them is one index range.
CREATE INDEX ci_annotations_check ON ci_annotations (check_id, annotation_id);

-- A check run's annotations on one file (a commit's, filtered by `path`): one index range per check.
CREATE INDEX ci_annotations_path ON ci_annotations (check_id, path, annotation_id);
