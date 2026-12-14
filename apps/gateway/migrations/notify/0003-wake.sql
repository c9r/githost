-- Inbox aspect "notify" v3 (src/events/wake.ts): when this principal last took a delivery, and
-- when its Inbox last said a delivery was waiting with no one taking, so it says so once.
CREATE TABLE IF NOT EXISTS wake (
  k INTEGER PRIMARY KEY CHECK (k = 1),
  took_at INTEGER,
  sent_at INTEGER
);
