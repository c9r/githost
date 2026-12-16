-- The repositories here each agent homed here made, or that an agent it started made (ReachOps.made):
-- one whose grant says it makes repositories reaches each besides the repositories its grant names,
-- so each is added to its grant's list as it's made, and again whenever auth sends the grant anew.
CREATE TABLE agent_made_repos (
  agent_id INTEGER NOT NULL,
  repo_id INTEGER NOT NULL,
  PRIMARY KEY (agent_id, repo_id)
) WITHOUT ROWID;
