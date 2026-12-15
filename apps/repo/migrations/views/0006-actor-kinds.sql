-- An agent's activity by kind (GET /views/activity?kinds=): each kind asked reads its own range of
-- this index, newest first, so a filtered page reads at most a page per kind, however rare the
-- kinds are among what the agent did.
CREATE INDEX actor_feed_kind ON actor_feed (account_id, kind, at, tenant_id, seq);
