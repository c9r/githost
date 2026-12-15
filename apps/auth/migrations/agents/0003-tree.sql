-- The tree at an agent's own object: who made it, and its chain up to the root (creator first, at
-- most lib's MAX_CLAIMS_CHAIN links, the seal's own cap). One row, made with the agent.
CREATE TABLE AgentTree (
  accountId INTEGER PRIMARY KEY NOT NULL,
  creatorId INTEGER NOT NULL,
  -- JSON array of account ids, creator first.
  chain TEXT NOT NULL
) STRICT;
