-- Each issue's history (docs/api/record.md "History"): the commits a push brought that changed the
-- issue's file or its comments, with the old and new values of state, assignees, labels and rank,
-- recorded as the index follows a push. `seq` orders them (higher is newer). The last 50 entries
-- per issue are kept; `record_history_subjects` says whether the file's first commit is among
-- them (`created`) and how many were dropped (past 50, or a push too long to walk), so a reader
-- can tell a complete history from one whose earlier part is only in git's log. Issues that
-- existed before this table have no `created` entry: their earlier history isn't indexed.
-- Exported: a rebuild of the issue index doesn't recompute it.
CREATE TABLE record_history (
  subject TEXT NOT NULL,
  sha TEXT NOT NULL,
  seq INTEGER NOT NULL,
  at INTEGER NOT NULL,
  author TEXT NOT NULL,
  changed TEXT NOT NULL,
  body INTEGER NOT NULL,
  comments TEXT NOT NULL,
  PRIMARY KEY (subject, sha)
);
CREATE INDEX record_history_seq ON record_history (subject, seq);
CREATE TABLE record_history_subjects (
  subject TEXT PRIMARY KEY,
  created INTEGER NOT NULL DEFAULT 0,
  dropped INTEGER NOT NULL DEFAULT 0
);
