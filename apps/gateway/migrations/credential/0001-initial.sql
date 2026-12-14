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
  PRIMARY KEY (accountId, tokenId)
) STRICT;
-- Retention (docs/RETENTION.md): ended personal tokens go 90 days after they ended, oldest first.
CREATE INDEX TokenEnded ON Token (min(coalesce(revokedAt, expiresAt), coalesce(expiresAt, revokedAt))) WHERE kind = 'p';
