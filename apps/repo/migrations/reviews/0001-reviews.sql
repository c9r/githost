-- The reviews aspect: the Tenant's repositories' issues and pull requests, as ingest writes them
-- (review/upsert, review/removed), for review pages.
CREATE TABLE reviews (
  repo_id INTEGER NOT NULL,
  number INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('issue', 'pull')),
  state TEXT NOT NULL CHECK (state IN ('open', 'closed', 'merged')),
  title TEXT NOT NULL,
  author_id INTEGER NOT NULL,
  involved TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (repo_id, number)
);
CREATE INDEX reviews_updated ON reviews (updated_at);
