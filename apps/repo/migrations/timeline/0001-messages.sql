-- The timeline aspect (src/tenant/timeline/): every message an agent homed here sent or received,
-- whole, kept for as long as the Tenant is. The Inbox that took the message records it here, from
-- its outbox (inbox timeline_out), once for each end that's an agent: so a message between two
-- agents homed here is two rows, one sent and one received. Statuses, pushes and what was done to
-- the agent are read from their own tables beside these, by agent and time.
CREATE TABLE timeline_message (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  -- The Inbox's id for the message: the same at both ends, and recording it again changes nothing.
  message_id TEXT NOT NULL,
  -- The agent whose timeline it's in, and which way it went for that agent.
  account_id INTEGER NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('sent', 'received')),
  -- The other end: to_id for one sent, from_id for one received.
  other_id INTEGER NOT NULL,
  at INTEGER NOT NULL,
  from_id INTEGER NOT NULL,
  from_kind TEXT NOT NULL CHECK (from_kind IN ('user', 'agent')),
  to_id INTEGER NOT NULL,
  to_kind TEXT NOT NULL CHECK (to_kind IN ('user', 'agent')),
  text TEXT NOT NULL,
  -- The sender's session, when its credential was the session's own; null otherwise, never guessed.
  session TEXT,
  UNIQUE (message_id, account_id, direction)
);
CREATE INDEX timeline_message_at ON timeline_message (account_id, at, seq);
-- One conversation: the agent's messages with one other account.
CREATE INDEX timeline_message_with ON timeline_message (account_id, other_id, at, seq);
