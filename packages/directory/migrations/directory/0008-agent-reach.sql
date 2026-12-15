-- How many repositories an owned agent reaches, as its home Tenant last counted them: here and at
-- other Tenants, directly or through a team. The site administrators' list of agents shows it, as
-- main's did (account_reach), joining it to auth's agents by id. Repo's table (one writer per
-- table): the agent's home writes it from its queue (repo's views agent-reach) after a change to
-- the agent's grants; an agent with no row hasn't been counted yet.
CREATE TABLE agent_reach (
  id INTEGER PRIMARY KEY CHECK (id >= 1099511627776),
  owner_id INTEGER NOT NULL,
  repos INTEGER NOT NULL
);
