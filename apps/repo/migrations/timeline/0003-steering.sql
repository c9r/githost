-- An agent's stream (src/tenant/timeline/): of the messages it received, which steer it, and when it
-- heard each. A note steers it when it's from a person, or from an agent above it in its chain, as
-- the Inbox that took it knew its chain then; a teammate's or a reader's message doesn't. Heard is
-- when its session acknowledged the delivery that carried it (inbox slots-ops ack), and in which
-- session: null while it's waiting, or for one a person took in.
ALTER TABLE timeline_message ADD COLUMN steering INTEGER NOT NULL DEFAULT 0;
ALTER TABLE timeline_message ADD COLUMN heard_at INTEGER;
ALTER TABLE timeline_message ADD COLUMN heard_in TEXT;
-- The stream's notes, newest first.
CREATE INDEX timeline_message_steering ON timeline_message (account_id, at, seq)
  WHERE direction = 'received' AND steering = 1;
-- The notes an agent hasn't heard yet: few, since each is heard at its session's next step.
CREATE INDEX timeline_message_unheard ON timeline_message (account_id)
  WHERE direction = 'received' AND steering = 1 AND heard_at IS NULL;
