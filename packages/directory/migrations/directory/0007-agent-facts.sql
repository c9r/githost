-- When an owned agent was made (its first copy here: an agent copied before this has none, and
-- its row leaves the date out), and whether its credentials are revoked, a display copy beside its
-- retirement: the
-- administrators' list of agents says so, as the owner's own list does. Written by the owner's
-- Account when the agent's tree saga marks its row there (auth agents-ops markListed), with the
-- mark's time, so an older mark arriving late never undoes a newer one.
ALTER TABLE agents ADD COLUMN revoked INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0, 1));
ALTER TABLE agents ADD COLUMN mark_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE agents ADD COLUMN created_at INTEGER;
