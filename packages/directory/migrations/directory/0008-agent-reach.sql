-- How many repositories an owned agent reaches, as its home Tenant last counted them: here and at
-- other Tenants, directly or through a team. The site administrators' list of agents shows it, as
-- main's did (account_reach). Written by the agent's home from its queue (repo's views
-- agent-reach), after a change to the agent's grants; null until the home has counted.
ALTER TABLE agents ADD COLUMN repos INTEGER;
