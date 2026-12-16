-- What started a session when no one asked by hand: a repository's mod (register.ts's $.start), as
-- JSON Session.Cause. Null for a start by hand.
ALTER TABLE Session ADD COLUMN cause TEXT;

-- Each mod's start this agent was asked for, by its key (r<repoId>.<run>), and what it answered: the
-- session it started, or why not. A repeat answers as the first did. Kept 30 days.
CREATE TABLE ModStart (
  accountId INTEGER NOT NULL,
  key TEXT NOT NULL,
  session TEXT,
  why TEXT,
  at INTEGER NOT NULL,
  PRIMARY KEY (accountId, key)
);
