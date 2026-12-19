-- How an agent's turns end against its goal, for each of its sessions (MECHANISMS.md, "The goal"), as
-- githost's plugin says: the nudges given at a turn's end, how many of them got work done, and its last
-- rest with the goal unmet, with what it rested on (session.ts Rest, as JSON); NULL before one.
CREATE TABLE GoalRest (
  accountId INTEGER NOT NULL,
  session TEXT NOT NULL,
  nudges INTEGER NOT NULL DEFAULT 0 CHECK (nudges >= 0),
  nudgesWorked INTEGER NOT NULL DEFAULT 0 CHECK (nudgesWorked >= 0),
  rest TEXT,
  PRIMARY KEY (accountId, session)
) STRICT, WITHOUT ROWID;
