-- The pack aspect's Container jobs (design/repo-packs.md, "A Container job"): one row per repack,
-- scan or rewrite repo started on EngineDomain. `state` runs running → reported → swapped or refused
-- (a refusal may come straight from running, at the deadline). `inputs`: the packs it replaces (a
-- JSON array of keys); `output_key`: the pack it stores, garbage unless swapped in; `roots_hash`: the
-- roots a rewrite walked from, rechecked at its swap; `result`: the engine's report (PackJobReport's
-- result, JSON). At most one is running at a time (the unique index).
CREATE TABLE pack_jobs (
  job_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  state TEXT NOT NULL,
  inputs TEXT NOT NULL,
  output_key TEXT,
  roots_hash TEXT,
  started_at INTEGER NOT NULL,
  deadline INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  result TEXT
);

CREATE UNIQUE INDEX pack_jobs_running ON pack_jobs (state) WHERE state = 'running';
