-- The decisions aspect: open decisions asked of the principal (the gateway's inbox/0008), one per
-- record path, applied by version. A closed one stays a week as a marker (closed_at), so an older
-- version arriving late doesn't reopen it.
CREATE TABLE decisions (
  repo_id INTEGER NOT NULL,
  path TEXT NOT NULL,
  v INTEGER NOT NULL,
  open INTEGER NOT NULL,
  asked_at INTEGER NOT NULL,
  card TEXT NOT NULL,
  closed_at INTEGER,
  PRIMARY KEY (repo_id, path)
);
CREATE INDEX decisions_open ON decisions (open, asked_at, repo_id, path);
