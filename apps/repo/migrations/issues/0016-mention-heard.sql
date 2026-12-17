-- The agents each comment mentions, and when each heard it (program#379): a row per agent when the
-- comment's event is recorded (events/record.ts), then its Inbox's word once the agent's session
-- acknowledged the delivery that carried the mention (inbox/mentions/). Keyed by the comment's
-- event subject, so an issue file's comment is kept as a numbered one's is. A comment's reads join
-- it; nothing else reads it.
CREATE TABLE mention_heard (
  subject_kind TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  account_id INTEGER NOT NULL,
  -- Null until it heard it.
  heard_at INTEGER,
  -- The session whose credential acknowledged it; null when it wasn't a session's.
  heard_in TEXT
);
-- One row per comment and agent; its rowid keeps the comment's mention order.
CREATE UNIQUE INDEX mention_heard_key ON mention_heard (subject_kind, subject_id, account_id);
