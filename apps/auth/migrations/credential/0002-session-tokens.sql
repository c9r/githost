-- An agent's session tokens (kind 'a', `gha_`): minted by the credential aspect for the runner that
-- holds the session (GET /session/token), an hour each. Kept apart from Token: a session token
-- stands for its session, and verifies only while that session isn't ended (src/session/). The
-- secret is never stored: hash is its SHA-256, hex. Expired ones go a few at a time, as tokens are
-- minted.
CREATE TABLE SessionToken (
  accountId INTEGER NOT NULL,
  hash TEXT NOT NULL,
  session TEXT NOT NULL,
  createdAt INTEGER NOT NULL,
  expiresAt INTEGER NOT NULL,
  PRIMARY KEY (accountId, hash)
) STRICT;
CREATE UNIQUE INDEX SessionTokenHash ON SessionToken (hash);
CREATE INDEX SessionTokenExpires ON SessionToken (accountId, expiresAt);
