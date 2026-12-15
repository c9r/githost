-- A watch's id is its repository's (PUT /repos/:o/:r/watches/:id), so the copy is keyed by both:
-- two repositories' "agents" watches are two watches. The copy is the Repo's, put by its stream
-- (inbox/watch-put), so the table is rebuilt empty: nothing carries over (the owner, 2026-12-14).
DROP TABLE watches;
CREATE TABLE watches (
  repo_id INTEGER NOT NULL,
  watch_id TEXT NOT NULL,
  ref TEXT,
  paths TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_rang_at INTEGER,
  PRIMARY KEY (repo_id, watch_id)
) WITHOUT ROWID;
