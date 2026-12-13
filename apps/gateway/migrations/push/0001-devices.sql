-- Inbox aspect "push" v1 (src/push/, src/events/channels.ts): a person's devices and the pushes
-- waiting for them. Notify's own aspect in the Inbox DO (program project/notify notebooks/seams.md).

-- A device that takes pushes: its channel's address as JSON ({kind:"webpush", subscription}),
-- the name its owner gave it, and its quiet hours ({start, end, zone} or NULL). At most
-- MAX_DEVICES per principal. `endpoint` is the address's identity (a subscription's endpoint):
-- subscribing the same browser again updates its row.
CREATE TABLE devices (
  id TEXT PRIMARY KEY,
  endpoint TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  address TEXT NOT NULL,
  quiet TEXT,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);

-- What a device is still to be sent: one row per device and subject (`key`, the slot's), so a
-- newer settle of the subject replaces the waiting one. `due` is when it may go: now, the end of
-- the device's quiet hours, or a push service's Retry-After. `push` is the Push as JSON, in words.
CREATE TABLE push_queue (
  device TEXT NOT NULL,
  key TEXT NOT NULL,
  thread INTEGER NOT NULL,
  push TEXT NOT NULL,
  due INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (device, key)
);
CREATE INDEX push_queue_due ON push_queue(due);
