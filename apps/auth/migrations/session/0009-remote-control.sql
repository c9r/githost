-- At an agent's own object: whether its sessions run under Remote Control (program
-- projects/runner/notebooks/remote-control.md), so its owner can talk to it live from the Claude app.
-- A row means on. Only its owner, a person, turns it on or off (session-ops startSession), and every
-- runner job then says so (`agent.remote_control`). Such a session runs on its owner's Claude login
-- rather than through githost's door, so its spend is counted from its usage reports, after the fact.
CREATE TABLE RemoteControl (
  accountId INTEGER NOT NULL PRIMARY KEY,
  -- The person who turned it on, and when.
  setBy INTEGER NOT NULL,
  setAt INTEGER NOT NULL
) STRICT;
