-- The issue index (src/repo/record.ts, docs/API.md "The board"): the front matter of every issue
-- file (any *.md under <project>/<issues>/, `issues:` in .githost/config), for boards. Derived:
-- not exported (repo/export.ts NOT_EXPORTED); the next record pass rebuilds it.

-- One row per issue file at the index's tip (meta issues_from). `front` is its front matter as
-- JSON (strings and lists), read by key at query time, so a board's keys can change without a
-- rebuild. `at` is the commit time of the push that last changed the file (ms; a rebuild's tip
-- for files it found). `sha` and `changed_keys` are that change's commit and the front-matter keys
-- it changed, for watches (a reorder changes only the order key).
CREATE TABLE record_issues (
  path TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  title TEXT NOT NULL,
  front TEXT NOT NULL,
  at INTEGER NOT NULL,
  sha TEXT NOT NULL,
  changed_keys TEXT
);
CREATE INDEX record_issues_project ON record_issues (project);

-- A rebuild in progress, page by page (meta issues_cursor, issues_build), swapped in whole at the end.
CREATE TABLE record_issues_next (
  path TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  title TEXT NOT NULL,
  front TEXT NOT NULL,
  at INTEGER NOT NULL,
  sha TEXT NOT NULL,
  changed_keys TEXT
);
