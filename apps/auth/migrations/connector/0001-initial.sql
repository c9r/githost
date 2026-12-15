-- The connector aspect of the Account Domain (src/connector/): githost as its own OAuth 2.1
-- authorization server for mcp. What a person grants lives at their Account, so every use of a
-- token asks this object whether the grant still stands. Secrets are never stored: each code and
-- token is kept as its SHA-256, hex.

-- A connection: one client (named by its metadata document's URL) granted access to one resource
-- (mcp's canonical URL, exactly) as this person. It ends when revoked, after 30 days unused, or a
-- year after it was granted, whichever comes first.
CREATE TABLE ConnectorGrant (
  id TEXT PRIMARY KEY NOT NULL,
  clientId TEXT NOT NULL,
  clientName TEXT NOT NULL,
  redirectUri TEXT NOT NULL,
  resource TEXT NOT NULL,
  -- Space-separated, as OAuth writes scopes.
  scope TEXT NOT NULL,
  createdAt INTEGER NOT NULL,
  endsAt INTEGER NOT NULL,
  lastUsedAt INTEGER NOT NULL,
  revokedAt INTEGER
) STRICT;
CREATE INDEX ConnectorGrantCreated ON ConnectorGrant (createdAt);

-- An authorization code: single use, short lived, bound to the client, the redirect, the PKCE
-- challenge and the resource. grantId is set when it's exchanged, so a replay revokes the grant
-- its first use made. Expired, unused codes go as new ones come.
CREATE TABLE ConnectorCode (
  hash TEXT PRIMARY KEY NOT NULL,
  clientId TEXT NOT NULL,
  clientName TEXT NOT NULL,
  redirectUri TEXT NOT NULL,
  resource TEXT NOT NULL,
  scope TEXT NOT NULL,
  challenge TEXT NOT NULL,
  expiresAt INTEGER NOT NULL,
  grantId TEXT
) STRICT;
CREATE INDEX ConnectorCodeExpires ON ConnectorCode (expiresAt) WHERE grantId IS NULL;

-- Access and refresh tokens, minted in pairs. A refresh token is used once: its use (rotatedAt)
-- mints the next pair (successor). Within the retry grace it may be used once more (graceUsed),
-- which mints a fresh pair and ends the successor; any other reuse revokes the grant.
CREATE TABLE ConnectorToken (
  hash TEXT PRIMARY KEY NOT NULL,
  grantId TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
  pair TEXT NOT NULL,
  expiresAt INTEGER,
  rotatedAt INTEGER,
  successor TEXT,
  graceUsed INTEGER NOT NULL DEFAULT 0 CHECK (graceUsed IN (0, 1)),
  revokedAt INTEGER,
  createdAt INTEGER NOT NULL
) STRICT;
CREATE INDEX ConnectorTokenPair ON ConnectorToken (pair);
CREATE INDEX ConnectorTokenGrant ON ConnectorToken (grantId);
