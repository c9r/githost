-- The wake aspect (the gateway's notify/0003–0005, fresh at 0001, without the unused `held`): when
-- the agent last listened (took_at: a channel opened or closed), the last wake said and how often,
-- the causes it named, and whether a "took" waits to be sent.
CREATE TABLE wake (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  took_at INTEGER,
  sent_at INTEGER,
  tries INTEGER NOT NULL DEFAULT 0,
  said TEXT,
  took_pending INTEGER NOT NULL DEFAULT 0
);
-- wake/judge's mark.
CREATE TABLE wake_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  judge_at INTEGER,
  pending INTEGER NOT NULL DEFAULT 0
);
