-- Two more of a Project's workflows (GitHub's): auto-archive, one filter whose matches are archived,
-- checked at `next_at` by the object's alarm; and auto-add, each a repository and a filter whose
-- matching issues and pull requests are added as they're opened or change. The repository keeps that
-- this Project listens (project-items/0004-auto-add.sql); the filter is kept and judged here. An
-- item auto-added is made by the person who last set its workflow.
CREATE TABLE auto_archive (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  filter TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  next_at INTEGER
);
-- Items someone restored while auto-archive was on: it leaves each alone until the filter no longer
-- matches it, so a restore isn't undone by the next look.
CREATE TABLE auto_archive_kept (
  item_id INTEGER PRIMARY KEY
);
CREATE TABLE auto_adds (
  number INTEGER PRIMARY KEY,
  repo_id INTEGER NOT NULL,
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  filter TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  by_id INTEGER NOT NULL,
  by_login TEXT NOT NULL,
  by_type TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX auto_adds_by_repo ON auto_adds (repo_id);
