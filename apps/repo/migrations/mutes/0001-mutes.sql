-- The mutes aspect (the gateway's push/0002, 0004): a repository, a thread or a subject, muted
-- until a time or for good. key is as the principal names it (the repository's id, the thread's
-- id, the subject's key); target is what a slot is matched by (the repository's id, or the slot key).
CREATE TABLE mutes (
  kind TEXT NOT NULL CHECK (kind IN ('repo', 'thread', 'subject')),
  key TEXT NOT NULL,
  target TEXT NOT NULL,
  repo_id INTEGER,
  label TEXT NOT NULL,
  until INTEGER,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (kind, key)
);
CREATE INDEX mutes_target ON mutes (kind, target);
