-- Account aspect "sessions" v8: on a person's or org's Account DO, its agents by who made them, so
-- an agent's list of the agents it made (GET /user/agents) reads their compact states in one seek.
CREATE INDEX IF NOT EXISTS agents_by_creator ON agents (lower(creator_login), login_lc)
  WHERE creator_login IS NOT NULL;
