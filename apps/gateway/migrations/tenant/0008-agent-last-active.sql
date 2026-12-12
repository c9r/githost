-- Tenant aspect "tenant" v8 (V2-2, program agents-tree.md "Last active"): an agent's latest event of
-- any type, by id, is one index seek (agentStats' last_active_at).
CREATE INDEX IF NOT EXISTS feed_agent_last ON feed(agent_id, at) WHERE agent_id IS NOT NULL;
