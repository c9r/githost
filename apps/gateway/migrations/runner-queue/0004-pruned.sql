-- RunnerQueue migration runner-queue v4: the newest done_at of the done jobs retention has let go
-- (KEEP_DONE), so the runner's page says older ones may be gone (`jobs_pruned_before`).
CREATE TABLE jobs_pruned (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  before INTEGER NOT NULL
);
