-- When the agent's home was first told a moment of this session (the timeline's session kind), so a
-- session that began before githost kept moments is said to be at work at its next move, rather than
-- read as no session at all. Null until then.
ALTER TABLE Session ADD COLUMN momentToldAt INTEGER;
