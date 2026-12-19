-- The goal aspect at an agent's own object (MECHANISMS.md, "The goal"): the one goal it has, kept on
-- the agent so it outlives its sessions, and every act on it. `acts` numbers the acts, so writing
-- one reads nothing but this row.
CREATE TABLE Goal (
  accountId INTEGER PRIMARY KEY NOT NULL,
  -- The goal as last set; kept once it's called done or cleared, so an overruled call brings it back.
  sentence TEXT NOT NULL,
  body TEXT NOT NULL,
  -- The issue or issue file that carries the work ({repository, number} or {repository, path}), or NULL.
  issue TEXT,
  state TEXT NOT NULL CHECK (state IN ('working', 'says_done', 'idle', 'done', 'cleared')),
  -- When `state` last changed.
  stateAt INTEGER NOT NULL,
  setBy INTEGER NOT NULL,
  setAt INTEGER NOT NULL,
  version INTEGER NOT NULL,
  acts INTEGER NOT NULL,
  -- The claim waiting for a call ({at, evidence}), or NULL.
  claim TEXT,
  -- The last call on any of its goals (goal.ts LastCall), or NULL.
  lastCall TEXT
) STRICT;
-- Its history: who set, claimed and called what, and why. Kept for good.
CREATE TABLE GoalAct (
  accountId INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('set', 'claim', 'call')),
  at INTEGER NOT NULL,
  by INTEGER NOT NULL,
  -- The goal's version it was about.
  version INTEGER NOT NULL,
  -- What the act says, by kind (goal.ts ActSaid).
  said TEXT NOT NULL,
  PRIMARY KEY (accountId, seq)
) STRICT, WITHOUT ROWID;
