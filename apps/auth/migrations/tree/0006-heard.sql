-- The newest version of its creator's grant this agent was told of or checked its own against, and
-- which creator's it was: a change checked against an older one is refused, and an older one told late
-- is ignored.
ALTER TABLE TreeState ADD COLUMN heardFrom INTEGER;
ALTER TABLE TreeState ADD COLUMN heardVersion INTEGER;
