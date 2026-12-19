-- Indexes for what's asked of the record of use and of who was given a key (keys-sql.ts). Each leaves a repeat
-- use within its hour alone: it changes its row and no index.

-- One key's record, the latest hour first: last_at moved its entry with every request.
DROP INDEX keys_used_recent;
CREATE INDEX keys_used_recent ON keys_used (number, hour);

-- When a key was last sent with, by an agent, a CI job or the mirror: the latest hour anything was sent in. Not
-- partial on last_sent_at: every use changes that, which would write the index again each time. So hours in
-- which every request was refused are read past.
CREATE INDEX keys_used_kind ON keys_used (number, who_kind, hour);

-- What one agent was given: each start of its container asks.
CREATE INDEX keys_users_agent ON keys_users (agent_id, number);
