-- The watches aspect: the principal's copy of its watches (the gateway's inbox/0007, 0009), by the
-- watch's id. paths is a JSON list of globs; ref null is the default branch.
CREATE TABLE watches (
  watch_id TEXT PRIMARY KEY,
  repo_id INTEGER NOT NULL,
  ref TEXT,
  paths TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_rang_at INTEGER
);
