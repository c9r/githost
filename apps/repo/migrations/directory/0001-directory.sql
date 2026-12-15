-- The directory aspect: the Tenant's copies of its repositories and of the accounts it holds (its
-- own, and its agents'). Logins are display only, kept current by account/renamed.
CREATE TABLE repos (
  repo_id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  owner_id INTEGER NOT NULL,
  visibility TEXT NOT NULL CHECK (visibility IN ('public', 'private', 'internal'))
);
CREATE INDEX repos_name ON repos (name);
CREATE INDEX repos_owner ON repos (owner_id, name);
CREATE TABLE accounts (
  account_id INTEGER PRIMARY KEY,
  login TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('User', 'Organization', 'Bot')),
  name TEXT NOT NULL,
  -- An agent's owner; null for a person or an organization.
  owner_id INTEGER
);
CREATE INDEX accounts_owner ON accounts (owner_id);
