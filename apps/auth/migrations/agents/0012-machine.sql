-- Account aspect "agents" v12 (program#394, GitHub's Codespaces REST): each agent's machine on its
-- owner's listing row, as the agent told it (session/listed), so a person's codespaces are read here
-- and no agent or container is asked. machineSize null: it has no machine, and no codespace lists it.
ALTER TABLE OwnedAgent ADD COLUMN machineSize TEXT;
-- Whose Claude login it runs on (Remote Control's setBy): only they may open it. Null: nobody's.
ALTER TABLE OwnedAgent ADD COLUMN machineLoginOf INTEGER;
-- The repository its latest goal is in, `owner/name`; null: none.
ALTER TABLE OwnedAgent ADD COLUMN machineRepo TEXT;
ALTER TABLE OwnedAgent ADD COLUMN machineState TEXT;
ALTER TABLE OwnedAgent ADD COLUMN machineSince INTEGER;
ALTER TABLE OwnedAgent ADD COLUMN machineIdleMinutes INTEGER;

-- The machines, by agent id: written when an agent gains or loses one, never on a transition.
CREATE INDEX OwnedAgentMachine ON OwnedAgent (accountId)
  WHERE machineSize IS NOT NULL AND retiredAt IS NULL AND revokedAt IS NULL AND made = 1;
