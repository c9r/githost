-- The owner asks every agent it made once more (agents/0013): an agent's machine (program#394, its
-- codespace) is said only as it changes (account/machine), so one that has a machine already would be
-- missing from its owner's codespaces until its next start or transition.
INSERT INTO AgentsRetell (id, after) SELECT 1, 0 WHERE EXISTS (SELECT 1 FROM OwnedAgent)
  ON CONFLICT (id) DO UPDATE SET after = 0;
