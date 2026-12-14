-- Account aspect "sessions" v10: the newest started_at of the ended sessions retention has let go
-- (KEEP_SESSIONS), so the sessions list says older ones may be gone (`pruned_before`).
CREATE TABLE sessions_pruned (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  before INTEGER NOT NULL
);
