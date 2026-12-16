-- What a start by hand was asked, as a key (session-ops.ts startKey): the same start asked again while
-- this session is live answers it, and another start is busy. Null for a mod's start and for sessions
-- from before.
ALTER TABLE Session ADD COLUMN startKey TEXT;

-- A session's start or recast still being prepared from the agent's own queue (session/prepare): its
-- role's guide to read, as `byId` may (role, program), and then, for a start, the runner job to queue
-- (`job`, JSON SessionOps.PrepareJob, its kit added from the guide). A row goes once both are done, or
-- when the session's start fails, at `giveUpAt` at the latest.
CREATE TABLE SessionPrepare (
  accountId INTEGER NOT NULL,
  session TEXT NOT NULL,
  byId INTEGER NOT NULL,
  byLogin TEXT NOT NULL,
  -- The role whose guide is still to be read; null once read, or when there's none.
  role TEXT,
  program TEXT,
  -- JSON: the runner job, once the guide is read; null for a recast, or once queued.
  job TEXT,
  -- A recast's role, set anew (`setAt` of the change asked): its line and wake follow the guide.
  recastAt INTEGER,
  -- The guide's role as it was before a recast, for the agent's line.
  recastWas TEXT,
  askedAt INTEGER NOT NULL,
  giveUpAt INTEGER NOT NULL,
  PRIMARY KEY (accountId, session)
) STRICT;
