-- The signin aspect of the Registry DO (src/signin/): external identities linked to person
-- accounts, the instance's sign-in settings (join policy, domains, first-admin claim), invites.
CREATE TABLE IF NOT EXISTS SignInIdentity (
  provider TEXT NOT NULL,
  subject TEXT NOT NULL,
  login TEXT NOT NULL,
  loginLc TEXT NOT NULL,
  email TEXT,
  createdAt INTEGER NOT NULL,
  lastUsedAt INTEGER,
  PRIMARY KEY (provider, subject)
);
CREATE INDEX IF NOT EXISTS SignInIdentityLogin ON SignInIdentity (loginLc);
CREATE INDEX IF NOT EXISTS SignInIdentityEmail ON SignInIdentity (email);
CREATE TABLE IF NOT EXISTS SignInSetting (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS SignInInvite (
  email TEXT PRIMARY KEY,
  invitedBy TEXT NOT NULL,
  createdAt INTEGER NOT NULL,
  usedBy TEXT,
  usedAt INTEGER
);
