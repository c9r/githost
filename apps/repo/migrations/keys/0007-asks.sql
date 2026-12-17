-- An agent asking for a key it lacks (keys-ops.ts, ask): the name, where it would go, and why, in its own words.
-- A person answers by saving the key and giving the agent its use in one write (or giving one saved already),
-- or declines; either way the ask goes. One open ask an agent and name, at most MAX_ASKS here. A transfer ends
-- them all, as it ends every use: whoever has it now chose none of these agents.
CREATE TABLE keys_asks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id INTEGER NOT NULL,
  -- The agent's owner, whose Tenant answers for it, as for a use.
  owner_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  -- KeyPlace.Place, as JSON.
  place TEXT NOT NULL,
  why TEXT NOT NULL,
  asked_at INTEGER NOT NULL,
  UNIQUE (agent_id, name)
);
