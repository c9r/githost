-- The record of use (keys-ops.ts, use and jobUse): each request an agent or a job asked to send with a key, the
-- refused as well, counted an hour a row by where it went and which call it was. Written with the answer, read
-- by people on the key's page (GET /keys/:number/uses). Rows older than KEEP_USED_MS go a few at a write; a
-- key's go with it, as the audit log keeps what happened to the key itself.
CREATE TABLE keys_used (
  number INTEGER NOT NULL,
  who_kind TEXT NOT NULL CHECK (who_kind IN ('agent', 'job')),
  who_id INTEGER NOT NULL,
  -- The hour's start, ms since the epoch.
  hour INTEGER NOT NULL,
  host TEXT NOT NULL,
  -- The place's name for the call, or the method alone: never the path, which can carry a credential.
  call TEXT NOT NULL,
  sent INTEGER NOT NULL,
  refused INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  -- The last one sent; null when every one was refused.
  last_sent_at INTEGER,
  -- The last refusal's reason, as the agent was told it.
  why TEXT,
  PRIMARY KEY (number, who_kind, who_id, hour, host, call)
);
CREATE INDEX keys_used_recent ON keys_used (number, last_at);
CREATE INDEX keys_used_hour ON keys_used (hour);
