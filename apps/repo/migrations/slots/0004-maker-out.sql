-- Set on an organization's agent's line when whoever made the agent has no role in the line's
-- repository as one of the organization's: they may have left it, so their change wakes no one.
ALTER TABLE slots ADD COLUMN maker_out INTEGER NOT NULL DEFAULT 0;
