-- The directory aspect: the Tenant's copies of its repositories and accounts. Logins and owners
-- are stored lowercased. Columns beyond what the one rule reads come with the directory's port.
CREATE TABLE repos (
  tenantId INTEGER NOT NULL,
  repoId INTEGER NOT NULL,
  name TEXT NOT NULL,
  owner TEXT NOT NULL,
  visibility TEXT NOT NULL CHECK (visibility IN ('public', 'private', 'internal')),
  PRIMARY KEY (tenantId, repoId)
);
CREATE INDEX repos_owner ON repos (tenantId, owner, name);
-- The tenant's own account and its Bots: a User administers its Bots' repositories.
CREATE TABLE accounts (
  tenantId INTEGER NOT NULL,
  login TEXT NOT NULL,
  accountId INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('User', 'Organization', 'Bot')),
  botOwner TEXT,
  PRIMARY KEY (tenantId, login)
);
