-- DB_ACCOUNTS v4: the Registry's sign-in settings and identities (migrations/signin/0001-initial.sql),
-- mirrored (REGISTRY_MIRROR), for GET /api/instance and /api/me/identities. Private columns of a
-- private database, like the rest; invites aren't here.
CREATE TABLE IF NOT EXISTS SignInSetting (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS SignInIdentity (
  provider TEXT NOT NULL,
  issuer TEXT NOT NULL,
  subject TEXT NOT NULL,
  login TEXT NOT NULL,
  loginLc TEXT NOT NULL,
  email TEXT,
  createdAt INTEGER NOT NULL,
  lastUsedAt INTEGER,
  PRIMARY KEY (provider, issuer, subject)
);
CREATE INDEX IF NOT EXISTS SignInIdentityLogin ON SignInIdentity (loginLc);
