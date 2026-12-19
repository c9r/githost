-- The owner asks every agent it made once more (agents/0013): the goal each one has, which its home's
-- listing keeps now and is told only as it changes, so a goal set before would be missing there.
INSERT INTO AgentsRetell (id, after) SELECT 1, 0 WHERE EXISTS (SELECT 1 FROM OwnedAgent)
  ON CONFLICT (id) DO UPDATE SET after = 0;
