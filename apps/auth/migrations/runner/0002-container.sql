-- A runner of kind `container` (program projects/runner/notebooks/hosted.md): one agent's own, made by
-- githost on its first start. It has no credential, so no hash: the engine Worker signs for it, each
-- call naming its agent. SQLite can't relax a CHECK or a NOT NULL, so the table is made again.
CREATE TABLE RunnerNext (
  accountId INTEGER NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('local', 'container')),
  capacity INTEGER NOT NULL CHECK (capacity >= 1 AND capacity <= 64),
  -- The credential's SHA-256, hex (credential.ts `hash`): its text is never stored.
  hash TEXT UNIQUE,
  -- The one agent a container is for.
  agentId INTEGER,
  -- The person who registered it, or first started the container's agent.
  createdBy INTEGER NOT NULL,
  createdAt INTEGER NOT NULL,
  lastUsedAt INTEGER,
  revokedAt INTEGER,
  CHECK ((kind = 'container') = (agentId IS NOT NULL)),
  CHECK ((kind = 'container') = (hash IS NULL)),
  PRIMARY KEY (accountId, id)
) STRICT;
INSERT INTO RunnerNext
  (accountId, id, name, kind, capacity, hash, agentId, createdBy, createdAt, lastUsedAt, revokedAt)
  SELECT accountId, id, name, kind, capacity, hash, NULL, createdBy, createdAt, lastUsedAt, revokedAt
  FROM Runner;
DROP TABLE Runner;
ALTER TABLE RunnerNext RENAME TO Runner;
CREATE INDEX RunnerLive ON Runner (accountId, kind, name, id) WHERE revokedAt IS NULL;
CREATE UNIQUE INDEX RunnerAgent ON Runner (accountId, agentId) WHERE agentId IS NOT NULL;
