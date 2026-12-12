-- The Account DO's actor queue (src/accounts/queue): work that must not interleave, drained one
-- message at a time by the alarm. Lower priority numbers go first.
CREATE TABLE account_queue (
  messageId INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  payload TEXT NOT NULL,
  priority INTEGER NOT NULL,
  scheduled INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  createdAt INTEGER NOT NULL
) STRICT;
CREATE INDEX account_queue_claim ON account_queue (priority, scheduled, messageId);
