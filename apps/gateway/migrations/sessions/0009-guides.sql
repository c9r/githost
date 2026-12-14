-- Account aspect "sessions" v9 (src/runners/guide.ts): a session's role and the guide it was
-- started with, read from its program's repository and pinned to that commit (V11's roles). The
-- text is kept while the session lives, for its plugin to read; an ended one keeps which role,
-- program and commit, and lets the text go.
CREATE TABLE session_guides (
  session TEXT PRIMARY KEY,
  role TEXT NOT NULL,
  program TEXT NOT NULL,
  commit_id TEXT NOT NULL,
  files TEXT NOT NULL,
  cut INTEGER NOT NULL DEFAULT 0,
  text TEXT,
  set_at INTEGER NOT NULL,
  set_by TEXT NOT NULL
) WITHOUT ROWID;
