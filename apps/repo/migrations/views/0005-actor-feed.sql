-- An agent's activity, at its home (the agent pages' activity tab): every event an agent homed here
-- acted in, at any Tenant. This Tenant's own events are copied at ingest; another Tenant's arrive
-- as views items (`acted`), in its outbox order. Each is the feed row as its Tenant keeps it, under
-- (tenant, seq). Kept as long as a feed keeps its events (90 days, retention/prune), then pruned in
-- bounded steps by time.
CREATE TABLE actor_feed (
  account_id INTEGER NOT NULL,
  tenant_id INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  at INTEGER NOT NULL,
  repo_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL,
  subject_kind TEXT,
  subject_id TEXT,
  title TEXT,
  PRIMARY KEY (account_id, tenant_id, seq)
);
CREATE INDEX actor_feed_at ON actor_feed (account_id, at, tenant_id, seq);
CREATE INDEX actor_feed_prune ON actor_feed (at);
