-- The agents aspect of the Account Domain (src/agents/): an agent's grant, at the agent's own
-- object. One row, made with the agent at version 0. The home Tenant holds a copy, delivered on the
-- Account stream (account/grant); this row is the authority.
CREATE TABLE AgentGrant (
  accountId INTEGER PRIMARY KEY NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 0),
  -- The grant as JSON (Agents.Grant), or NULL: unrestricted.
  limits TEXT
) STRICT;
