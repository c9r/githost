-- An agent's stop, delivered with its grant (account/grant): when, NULL while it isn't stopped, and
-- the login of who stopped it last, kept once it begins again. Its seals carry their own; this is for
-- what acts for it without one.
ALTER TABLE agent_grants ADD COLUMN stopped_at INTEGER;
ALTER TABLE agent_grants ADD COLUMN stopped_by TEXT;
