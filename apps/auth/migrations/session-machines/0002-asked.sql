-- Who is asked whether a session's transcript may go up: the person whose machine it is
-- (machine-ops.ts askedOf), found as the session began. Null for a session from before this: its
-- agent's owner was asked, and is still.
ALTER TABLE SessionMachine ADD COLUMN askedId INTEGER;
