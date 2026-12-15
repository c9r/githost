-- The involved aspect: involvement search's snapshots (the gateway's inbox/0003–0004, in the
-- contract's shape), one per item, newest kept. involved_fts indexes title and body, rowid =
-- involved_id, written beside each row.
CREATE TABLE involved (
  involved_id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  key TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  author_id INTEGER,
  updated_at INTEGER NOT NULL,
  UNIQUE (repo_id, kind, key)
);
CREATE INDEX involved_author ON involved (author_id, involved_id);
CREATE VIRTUAL TABLE involved_fts USING fts5(title, body);
