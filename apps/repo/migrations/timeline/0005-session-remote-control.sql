-- A session's "remote-control" moment: its runner said a new Remote Control link (ingest.ts). The
-- moment came after 0002's CHECK, which refused it, and an account's ordered stream held everything
-- behind the refused event (githost.ai, 17 Dec: githost/lead's grant waited behind it). SQLite can't
-- widen a CHECK in place, so the table is made again, each row at its seq, with its indexes.
CREATE TABLE timeline_session_5 (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL,
  session TEXT NOT NULL,
  moment TEXT NOT NULL CHECK (
    moment IN ('started', 'resumed', 'waiting', 'failed', 'remote-control', 'ended')
  ),
  why TEXT,
  until INTEGER,
  detail TEXT,
  at INTEGER NOT NULL,
  by_id INTEGER
);
INSERT INTO timeline_session_5 (seq, account_id, session, moment, why, until, detail, at, by_id)
  SELECT seq, account_id, session, moment, why, until, detail, at, by_id FROM timeline_session;
DROP TABLE timeline_session;
ALTER TABLE timeline_session_5 RENAME TO timeline_session;
CREATE INDEX timeline_session_at ON timeline_session (account_id, at, seq);
CREATE INDEX timeline_session_of ON timeline_session (account_id, session, at, seq);
