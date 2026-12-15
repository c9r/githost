-- The built-in watch (the gateway's WATCHED): a change on the default branch to the files every
-- agent works by (AGENTS.md, CLAUDE.md, .github/AGENTS.md, CODEOWNERS) tells each agent with open
-- work here. A pending row of kind 'watched' tells them a page at a time; `cursor` is the last
-- agent told. Agents with open work are the index's rows pushed by an agent (owner_id set), one
-- seek each through branch_paths_agents.
ALTER TABLE overlap_pending ADD COLUMN cursor INTEGER NOT NULL DEFAULT 0;
CREATE INDEX branch_paths_agents ON branch_paths (agent_id) WHERE owner_id IS NOT NULL;
