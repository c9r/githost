-- The push aspect (the gateway's push/0001, 0003, stats/0001): devices, the pushes queued for
-- them, presence, hourly counters, and push/drain's mark. A device's id is the caller's; its
-- endpoint is a credential, never answered back.
CREATE TABLE devices (
  device_id TEXT PRIMARY KEY,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  name TEXT NOT NULL,
  quiet_start INTEGER,
  quiet_end INTEGER,
  quiet_zone TEXT,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);
-- One queued push per device and subject; expires_at: past it, the push is dropped, not sent.
CREATE TABLE push_queue (
  device_id TEXT NOT NULL,
  key TEXT NOT NULL,
  repo_id INTEGER,
  thread_id INTEGER NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  url TEXT NOT NULL,
  at INTEGER NOT NULL,
  due INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (device_id, key)
);
CREATE INDEX push_queue_due ON push_queue (due);
-- The principal is looking at a thread until `until`: its pushes are dropped meanwhile.
CREATE TABLE viewing (
  thread_id INTEGER PRIMARY KEY,
  until INTEGER NOT NULL
);
CREATE TABLE stats (
  hour INTEGER PRIMARY KEY,
  delivered INTEGER NOT NULL DEFAULT 0,
  pushed INTEGER NOT NULL DEFAULT 0,
  taken INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE push_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  drain_at INTEGER,
  pending INTEGER NOT NULL DEFAULT 0
);
