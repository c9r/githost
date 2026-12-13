-- Account aspect "account" v9 (program projects/platform/notebooks/mcp.md, "The owner's connector"):
-- githost is its own OAuth authorization server for /mcp, and what it grants lives in the owner's
-- Account DO, so every token use asks this DO whether the grant still stands.

-- A connection: one client (named by its metadata document's URL) granted access to one resource
-- (githost's /mcp, exactly) as this account. It ends when revoked, after 30 days unused, or a year
-- after it was granted, whichever comes first.
CREATE TABLE IF NOT EXISTS connector_grants (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  client_name TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  resource TEXT NOT NULL,
  scope TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  ends_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL,
  revoked_at INTEGER
);

-- An authorization code (stored as its SHA-256 hex): single use, short lived, bound to the client,
-- the redirect, the PKCE challenge and the resource. `grant_id` is set when it is exchanged, so a
-- replay can revoke the grant it made.
CREATE TABLE IF NOT EXISTS connector_codes (
  hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  client_name TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  resource TEXT NOT NULL,
  scope TEXT NOT NULL,
  challenge TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  grant_id TEXT
);

-- Access and refresh tokens (SHA-256 hex), minted in pairs. A refresh token is used once: its use
-- (`rotated_at`) mints the next pair (`successor`). Within the retry grace it may be used once more
-- (`grace_used`), which mints a fresh pair and ends the successor; any other reuse revokes the grant.
CREATE TABLE IF NOT EXISTS connector_tokens (
  hash TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  pair TEXT NOT NULL,
  expires_at INTEGER,
  rotated_at INTEGER,
  successor TEXT,
  grace_used INTEGER NOT NULL DEFAULT 0,
  revoked_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS connector_tokens_pair ON connector_tokens (pair);
CREATE INDEX IF NOT EXISTS connector_tokens_grant ON connector_tokens (grant_id);
