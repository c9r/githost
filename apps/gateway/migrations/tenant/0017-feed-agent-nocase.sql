-- Tenant aspect "tenant" v17: the feed's `?agent=` matches a login under any casing, as logins
-- match everywhere else. The rows keep the actor's login as the event carried it; this index lets
-- the filter seek by `agent COLLATE NOCASE` as feed_agent let it seek by the exact spelling.
CREATE INDEX IF NOT EXISTS feed_agent_nocase ON feed(agent COLLATE NOCASE, seq);
