-- The Inbox's mentions aspect (src/inbox/mentions/): the comments that mentioned this agent, until
-- its session takes in the delivery carrying them (mention_pending, by slot), then the word that it
-- heard them, waiting to be told to each comment's repository (mention_out). Deleted once the
-- repository has answered. Bounded by the slots: a slot's mentions until its next acknowledgment.
CREATE TABLE mention_pending (
  slot_key TEXT NOT NULL,
  repo_id INTEGER NOT NULL,
  -- The comment's event in its repository's log.
  seq INTEGER NOT NULL,
  PRIMARY KEY (slot_key, repo_id, seq)
) WITHOUT ROWID;
CREATE TABLE mention_out (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_id INTEGER NOT NULL,
  -- {seq, accountId, at, session}, as the repository's POST /mentions/heard takes it.
  body TEXT NOT NULL
);
CREATE INDEX mention_out_repo ON mention_out (repo_id, seq);
-- mentions/send's mark (inbox-marks.ts).
CREATE TABLE mentions_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  send_at INTEGER,
  pending INTEGER NOT NULL DEFAULT 0
);
