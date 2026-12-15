-- A Domain's actor queue (src/queue, the owner's backend-actor): work that must be ordered or
-- scheduled, drained by the alarm alone, one message at a time. Append, claim and ack: nothing
-- else reads it. A message whose receiver threw stays at the head, held until heldUntil, and
-- nothing behind it runs; attempts are counted as it's claimed.
CREATE TABLE actor_queue (
  messageId INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  payload TEXT NOT NULL,
  priority INTEGER NOT NULL,
  scheduled INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  heldUntil INTEGER,
  claimedAt INTEGER,
  createdAt INTEGER NOT NULL
) STRICT;
CREATE INDEX actor_queue_claim ON actor_queue (priority, scheduled, messageId) WHERE claimedAt IS NULL;
