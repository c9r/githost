-- The Inbox's timeline aspect (src/inbox/timeline/): messages this Inbox took, waiting to be kept in
-- the timelines of the agents at either end, at their homes (the Tenant's timeline_message). Written
-- in the message's own transaction, so none is delivered without its copies; deleted once its home
-- has answered. One message makes at most two rows here: the sender's home and this account's.
CREATE TABLE timeline_out (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  home_id INTEGER NOT NULL,
  -- The Tenant's Timeline.Recorded, as JSON.
  body TEXT NOT NULL
);
-- timeline/send's mark (inbox-marks.ts).
CREATE TABLE timeline_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  send_at INTEGER,
  pending INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX timeline_out_home ON timeline_out (home_id, seq);
