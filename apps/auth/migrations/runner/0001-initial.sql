-- The runner aspect of the Account Domain (src/runner/), at an owner's object (a person's or an
-- organization's): the runners it registered, each with its credential's hash. Ported from the
-- gateway's runners/0001-runners.sql. Not in Token: a runner credential authenticates as no
-- account, so the credential aspect's verify never finds it.
--
-- Runner: a removed runner keeps its row with revokedAt set, and its credential stops at once.
CREATE TABLE Runner (
  accountId INTEGER NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('local')),
  capacity INTEGER NOT NULL CHECK (capacity >= 1 AND capacity <= 64),
  -- The credential's SHA-256, hex (credential.ts `hash`): its text is never stored.
  hash TEXT NOT NULL UNIQUE,
  -- The person who registered it.
  createdBy INTEGER NOT NULL,
  createdAt INTEGER NOT NULL,
  lastUsedAt INTEGER,
  revokedAt INTEGER,
  PRIMARY KEY (accountId, id)
) STRICT;
CREATE INDEX RunnerLive ON Runner (accountId, name, id) WHERE revokedAt IS NULL;

-- RunnerPlacement: which runner each of the owner's agents has a live session on, at most one per
-- agent. Pick counts a runner's load from it; the session aspect writes it.
CREATE TABLE RunnerPlacement (
  accountId INTEGER NOT NULL,
  agentId INTEGER NOT NULL,
  runnerId TEXT NOT NULL,
  since INTEGER NOT NULL,
  PRIMARY KEY (accountId, agentId)
) STRICT;
CREATE INDEX RunnerPlacementRunner ON RunnerPlacement (accountId, runnerId);
