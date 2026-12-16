-- A child moving to another creator, other than by this agent's retirement: handed to another of this
-- account's agents (reassign), or passed up to this agent's creator when it was stopped. The row is
-- written by the request and carried out by the saga, which tries a step again until it's done; it
-- goes when the child has arrived (tree-ops movePage). One per child at most.
CREATE TABLE TreeMove (
  childId INTEGER PRIMARY KEY NOT NULL,
  -- The child's new creator, and the chain it heads (JSON ids, toId first).
  toId INTEGER NOT NULL,
  chain TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('reassigned', 'passed')),
  -- Who moved it: who reassigned it, or who stopped this agent.
  byId INTEGER,
  at INTEGER NOT NULL,
  -- A reassign's: the grant toId held when it was asked (JSON; NULL: none, which bounds nothing), which
  -- the child is narrowed to while this account is still its creator, before it's rechained; narrowed
  -- once that's done, so a step tried again after the rechain doesn't ask again.
  "grant" TEXT,
  narrowed INTEGER NOT NULL DEFAULT 0 CHECK (narrowed IN (0, 1)),
  -- The act that moved it (@githost/lib/audit Cause, JSON): the reassign's, or the stop's. The child's
  -- audit entries for the move are part of it. NULL: not known.
  cause TEXT
) STRICT;

-- This agent was stopped: its children past passAfter (NULL when none runs) are still to be passed up
-- to its creator, a page at a time, each a TreeMove; passBy stopped it, in the act passCause (JSON).
ALTER TABLE TreeState ADD COLUMN passAfter INTEGER;
ALTER TABLE TreeState ADD COLUMN passBy INTEGER;
ALTER TABLE TreeState ADD COLUMN passCause TEXT;
