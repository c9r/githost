-- Where asking the owner's agents to tell their home Tenant what its listing keeps of them stands
-- (agents-retell-ops.ts): those with an id above `after` are still to be asked; no row: all have been.
-- The Tenant's listing starts without any agent's run or spend, and an agent at rest sends neither by
-- itself. An owner with agents gets its row here; asking starts at its next wake.
CREATE TABLE AgentsRetell (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  after INTEGER NOT NULL,
  queued INTEGER NOT NULL DEFAULT 0 CHECK (queued IN (0, 1))
) STRICT;
INSERT INTO AgentsRetell (id, after) SELECT 1, 0 WHERE EXISTS (SELECT 1 FROM OwnedAgent);
