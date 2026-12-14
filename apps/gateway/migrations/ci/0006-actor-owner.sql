-- An agent's owner, beside its GitHub type: a check run or commit status an agent posts says whom
-- it speaks for (`creator.agent_owner`), as the pull request it reports on does. Rows from before
-- have no owner until the agent next acts through CI.
ALTER TABLE ci_actors ADD COLUMN owner TEXT;
ALTER TABLE ci_actors ADD COLUMN owner_type TEXT;
