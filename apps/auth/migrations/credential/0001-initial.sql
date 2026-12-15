-- The credential aspect of the Account Domain (src/credential/): personal access tokens (kind
-- 'p') and web sessions (kind 's'). The secret is never stored: hash is its SHA-256, hex.
CREATE TABLE Token (
  accountId INTEGER NOT NULL,
  tokenId TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('p', 's')),
  name TEXT NOT NULL,
  hash TEXT NOT NULL UNIQUE,
  -- 1: the account's whole reach (sessions, classic tokens); 0: narrowed by the columns below.
  full INTEGER NOT NULL CHECK (full IN (0, 1)),
  permissions TEXT NOT NULL,
  repositories TEXT NOT NULL,
  refs TEXT,
  paths TEXT,
  expiresAt INTEGER,
  lastUsedAt INTEGER,
  revokedAt INTEGER,
  createdAt INTEGER NOT NULL,
  -- A session's: the personal token whose sign-in opened it (rotating that token ends it); null
  -- for a session sign-in opened, and for every token.
  openedBy TEXT,
  PRIMARY KEY (accountId, tokenId)
) STRICT;
CREATE INDEX TokenOpenedBy ON Token (accountId, openedBy) WHERE openedBy IS NOT NULL;
-- Retention (docs/RETENTION.md): ended personal tokens go 90 days after they ended, oldest first.
CREATE INDEX TokenEnded ON Token (min(coalesce(revokedAt, expiresAt), coalesce(expiresAt, revokedAt))) WHERE kind = 'p';
-- The retention pass's wake mark (one row per account at most): when ended tokens are next due to
-- go, and the generation of the one message that will come for them. A cause sets an earlier due
-- time with a new generation and enqueues; a message whose generation isn't the row's is stale.
CREATE TABLE CredentialRetention (
  accountId INTEGER PRIMARY KEY NOT NULL,
  dueAt INTEGER NOT NULL,
  generation INTEGER NOT NULL
) STRICT;
