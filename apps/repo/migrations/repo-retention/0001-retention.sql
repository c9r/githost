-- The repository's retention (retention-ops.ts): when its next daily step is due, null when none is
-- queued, how far into the event log it has read, and the size its database was last warned about.
CREATE TABLE repo_retention (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  due INTEGER,
  events_read INTEGER NOT NULL DEFAULT 0,
  warned_bytes INTEGER NOT NULL DEFAULT 0
);
