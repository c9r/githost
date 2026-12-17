-- The moments of each agent's sessions (ingest's account/session, from its Account): started,
-- resumed, waiting until a time, failed, ended, with a fixed word for why and the runner's own words.
-- The timeline lists them, and every status reads its own session's newest one, so a reader can tell
-- a status said in a live session from one whose session waits, failed or ended.
CREATE TABLE timeline_session (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL,
  session TEXT NOT NULL,
  moment TEXT NOT NULL CHECK (moment IN ('started', 'resumed', 'waiting', 'failed', 'ended')),
  why TEXT,
  -- When it carries on by itself: a waiting moment's.
  until INTEGER,
  detail TEXT,
  at INTEGER NOT NULL
);
CREATE INDEX timeline_session_at ON timeline_session (account_id, at, seq);
-- One session's newest moment: what a status reads.
CREATE INDEX timeline_session_of ON timeline_session (account_id, session, at, seq);
