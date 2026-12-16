-- The stop aspect at an agent's own object: its last stop, by whom and when. The stop is the agent's,
-- not its session's: while it stands, every token of the agent's may read and save its work, and
-- nothing else. One row, made at the first stop.
CREATE TABLE StopMark (
  accountId INTEGER PRIMARY KEY NOT NULL,
  at INTEGER NOT NULL,
  byId INTEGER NOT NULL,
  -- Their login then: what the agent is told.
  byLogin TEXT NOT NULL,
  -- What they stopped it as, which says who may undo it (stop.ts, Stop.Rank).
  rank TEXT NOT NULL CHECK (rank IN ('agent', 'person', 'owner')),
  -- NULL while it stands. Else what lifted it: the session a start opened, so undoing that start
  -- puts the stop back; '' when it was lifted without one.
  lifted TEXT
) STRICT;
