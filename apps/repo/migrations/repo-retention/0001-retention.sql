-- The repository's retention (retention-ops.ts): when its next daily step is due, null when none is
-- queued, and the size its database was last warned about.
CREATE TABLE repo_retention (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  due INTEGER,
  warned_bytes INTEGER NOT NULL DEFAULT 0
);
