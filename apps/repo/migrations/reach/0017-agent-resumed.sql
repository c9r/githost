-- When an agent last began again after being stopped (or revoked, then restored), as this home heard
-- it; NULL if it never was. What it set going before then stays off: a CI run it started earlier
-- doesn't get its write access back.
ALTER TABLE agent_grants ADD COLUMN resumed_at INTEGER;
-- When the agent was retired, as this home heard it, if it might still act until then; NULL if it
-- wasn't retired, or was stopped or revoked first. The runs it set going before then finish.
ALTER TABLE agent_grants ADD COLUMN retired_at INTEGER;
