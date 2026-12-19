-- Refused events taken again when the code changes (refused-replay-ops.ts). An event a Tenant couldn't
-- read or apply is kept in ingest's `rejected`; a deploy may have fixed why, as when a Repo's new kind of
-- event reaches a Tenant before its code does. `code`: the deployed version this object last woke with.
-- `at`, `kind`, `id`, `seq`: where the replay has got to among the kept rows, NULL when none is running.
CREATE TABLE refused_replay (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  code TEXT NOT NULL,
  at INTEGER,
  kind TEXT,
  id INTEGER,
  seq INTEGER
) STRICT;
