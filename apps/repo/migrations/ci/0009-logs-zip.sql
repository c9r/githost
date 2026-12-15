-- A run attempt's logs as one ZIP (ci-logs-ops.ts, ci-logs-sql.ts), built on its first download
-- and kept in the engine's bucket at `ci/<repo>/logs-zip/<run>/<attempt>`, a key that never
-- changes once built. This row is the attempt's mark: none (no row), building (a download took it
-- at `started_at`, and only its `token` settles it), or built (`bytes` long, at `built_at`). A
-- building mark past its timeout is taken again, so a download that died mid-build holds nothing.
CREATE TABLE ci_logs_zips (
  run_id INTEGER NOT NULL,
  attempt INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('building', 'built')),
  token TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  bytes INTEGER,
  built_at INTEGER,
  PRIMARY KEY (run_id, attempt)
) WITHOUT ROWID;
