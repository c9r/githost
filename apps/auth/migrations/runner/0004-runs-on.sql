-- The runner aspect v4: where each of the owner's agents runs (MECHANISMS.md §8, `runs-on`), as a person
-- chose it. `runner`: a runner id of the owner's (their computer), or 'githost' (githost's cloud).
-- `overflow`: 1 when a start that finds the computer offline or full goes to githost's cloud instead.
-- No row: the default, githost's cloud where the owner has a Claude key, else one of their computers.
-- A row per agent that has a choice; it goes when the agent is retired. A cap: at most the owner's agents.
CREATE TABLE RunsOn (
  agentId INTEGER PRIMARY KEY NOT NULL,
  runner TEXT NOT NULL,
  overflow INTEGER NOT NULL CHECK (overflow IN (0, 1)),
  setBy INTEGER NOT NULL,
  setAt INTEGER NOT NULL
) STRICT;
