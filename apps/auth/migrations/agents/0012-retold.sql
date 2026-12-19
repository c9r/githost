-- When the owner last asked an agent to tell its listing row again (agents-retell-ops.ts): an agent
-- its list shows that has never told it (listedGeneration 0) is asked, at most once an hour. It
-- refills what session/0012 dropped with SessionListed on githost.ai, from the agent's own Account,
-- which holds every field of it; null: never asked.
ALTER TABLE OwnedAgent ADD COLUMN retoldAt INTEGER;
