-- When an agent last began again after being stopped (or revoked, then restored), as this home heard
-- it; NULL if it never was. What it set going before then stays off: a CI run it started earlier
-- doesn't get its write access back.
ALTER TABLE agent_grants ADD COLUMN resumed_at INTEGER;
