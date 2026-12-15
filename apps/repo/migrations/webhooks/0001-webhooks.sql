-- A repository's webhooks (at most MAX_HOOKS) and the log of their deliveries (at most
-- KEEP_DELIVERIES per hook, none older than DELIVERY_KEEP_MS). A hook's secret is sealed under
-- DATA_KEYS (webhooks-seal.ts) and never leaves the Domain; its events are a JSON list of names.
CREATE TABLE webhooks (
  webhook_id INTEGER PRIMARY KEY AUTOINCREMENT,
  active INTEGER NOT NULL,
  events TEXT NOT NULL,
  url TEXT NOT NULL,
  content_type TEXT NOT NULL,
  insecure_ssl INTEGER NOT NULL,
  secret TEXT,
  last_code INTEGER,
  last_status TEXT NOT NULL DEFAULT 'unused',
  last_message TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- One row per attempt. request and response are JSON: {headers, payload, cut}.
CREATE TABLE webhook_deliveries (
  delivery_id INTEGER PRIMARY KEY AUTOINCREMENT,
  webhook_id INTEGER NOT NULL,
  guid TEXT NOT NULL,
  event TEXT NOT NULL,
  action TEXT,
  event_seq INTEGER,
  redelivery INTEGER NOT NULL,
  status_code INTEGER NOT NULL,
  status TEXT NOT NULL,
  duration_ms INTEGER NOT NULL,
  delivered_at INTEGER NOT NULL,
  attempt INTEGER NOT NULL,
  request TEXT NOT NULL,
  response TEXT NOT NULL
);
CREATE INDEX webhook_deliveries_hook ON webhook_deliveries (webhook_id, delivery_id);
