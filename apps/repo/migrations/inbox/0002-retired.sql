-- When the agent was retired, as auth said (PUT /retired): from then on what's addressed to it goes
-- to whoever stands in for it, and nothing else is kept.
ALTER TABLE inbox ADD COLUMN retired_at INTEGER;
