-- Watches (src/watches/store.ts, docs/api/record.md "Watches"): a principal's path globs on one
-- ref of this repository. A push of another principal's that changes a matching path notifies
-- the watcher once (reason `watch`, one thread per watch); the thread's read state, in the
-- watcher's Inbox DO, holds it until read. Exported: a watch is someone's standing request.

-- One row per watch. `login` is lowercase. `ref` is a full ref, or '' for the default branch
-- (whatever it is when a push arrives). `paths` is the JSON list of globs as given.
CREATE TABLE watches (
  login TEXT NOT NULL,
  id TEXT NOT NULL,
  ref TEXT NOT NULL,
  paths TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (login, id)
);

-- The index: one row per glob, keyed by its literal directory prefix ('' for a glob that starts
-- with a wildcard; the whole path for a glob with none), so a changed path finds its candidates
-- with one lookup over its ancestors.
CREATE TABLE watch_globs (
  login TEXT NOT NULL,
  id TEXT NOT NULL,
  ref TEXT NOT NULL,
  prefix TEXT NOT NULL,
  glob TEXT NOT NULL,
  PRIMARY KEY (login, id, glob)
);
CREATE INDEX watch_globs_prefix ON watch_globs (ref, prefix);

-- A push's changed paths on a watched ref, written in its ref update's transaction and matched
-- by the alarm's watch step, which notifies in pages of 50 watches (`after`: the last
-- login/id paged).
CREATE TABLE watch_pending (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  ref TEXT NOT NULL,
  watch_ref TEXT NOT NULL,
  before TEXT NOT NULL,
  oid TEXT NOT NULL,
  paths TEXT NOT NULL,
  actor TEXT NOT NULL,
  after TEXT NOT NULL DEFAULT '',
  page INTEGER NOT NULL DEFAULT 0,
  at INTEGER NOT NULL
);
