-- The owner asks every agent it made once more (agents/0013): what stopped one that nobody chose, and
-- what it has spent itself (session-stopped, ledger-own) are said only as they change, so an agent
-- already stopped would be missing from its owner's Home until something else happened to it.
INSERT INTO AgentsRetell (id, after) SELECT 1, 0 WHERE EXISTS (SELECT 1 FROM OwnedAgent)
  ON CONFLICT (id) DO UPDATE SET after = 0;
