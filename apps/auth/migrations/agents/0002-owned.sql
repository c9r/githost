-- The agents aspect at an owner's object (a person's or an organization's): the owner's agents, by
-- name, and the block of ids they're numbered from. An owned agent has no directory row: its name is
-- unique here among the owner's live agents, and its id comes from a block the owner took from the
-- directory (design/directory.md, id_blocks).
CREATE TABLE OwnedAgent (
  accountId INTEGER PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  nameLc TEXT NOT NULL,
  displayName TEXT NOT NULL,
  -- Who made it: the owner (a person), or another of the owner's agents.
  creatorId INTEGER NOT NULL,
  createdAt INTEGER NOT NULL,
  -- 0 while its construction is under way: the name and id are held, the agent may not exist yet.
  -- A retry with the same name and creator finishes it.
  made INTEGER NOT NULL CHECK (made IN (0, 1)),
  revokedAt INTEGER
) STRICT;
CREATE UNIQUE INDEX OwnedAgentLiveName ON OwnedAgent (nameLc) WHERE revokedAt IS NULL;

-- One row: the ids left in the owner's current block (next..last; none when next > last), and how
-- many live agents it has, kept as a count (MAX_AGENTS), never counted.
CREATE TABLE AgentIds (
  id INTEGER PRIMARY KEY NOT NULL CHECK (id = 1),
  next INTEGER NOT NULL,
  last INTEGER NOT NULL,
  live INTEGER NOT NULL CHECK (live >= 0)
) STRICT;
INSERT INTO AgentIds (id, next, last, live) VALUES (1, 0, -1, 0);
