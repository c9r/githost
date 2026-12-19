-- The owner asks every agent it made once more (agents/0013), retired ones included. A Tenant ignored
-- account/retired at first, so one retired then is still in its directory and its listing as if it
-- were there; the agent's own Account knows, and says so when asked.
INSERT INTO AgentsRetell (id, after) SELECT 1, 0 WHERE EXISTS (SELECT 1 FROM OwnedAgent)
  ON CONFLICT (id) DO UPDATE SET after = 0;
