-- The actor queue (src/domain/queue-sql.ts): work that must be ordered or scheduled, drained by the
-- alarm alone. A message is a pointer (its type and key); the work it points at is in the owning
-- aspect's tables. At most one unclaimed message per (type, key): enqueue coalesces into it.
CREATE TABLE IF NOT EXISTS queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  key TEXT NOT NULL,
  payload TEXT NOT NULL,
  priority INTEGER NOT NULL,
  scheduled INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  claimed_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS queue_pending ON queue (type, key) WHERE claimed_at IS NULL;
CREATE INDEX IF NOT EXISTS queue_due ON queue (priority, scheduled, id) WHERE claimed_at IS NULL;
