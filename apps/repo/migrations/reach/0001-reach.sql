-- The reach aspect: the facts the one rule reads, and what writes them. This Tenant is their single
-- writer. A row exists only while its fact holds: removing a member removes their team
-- memberships, and removing a team its memberships and grants, in the same transaction, so the
-- rule reads no tombstones.
CREATE TABLE members (
  account_id INTEGER PRIMARY KEY,
  role TEXT NOT NULL CHECK (role IN ('owner', 'member'))
);
CREATE TABLE base (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  role TEXT CHECK (role IN ('read', 'triage', 'write', 'maintain', 'admin'))
);
CREATE TABLE teams (
  team_id INTEGER PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL
);
CREATE TABLE team_members (
  team_id INTEGER NOT NULL,
  account_id INTEGER NOT NULL,
  PRIMARY KEY (team_id, account_id)
);
CREATE INDEX team_members_account ON team_members (account_id, team_id);
CREATE TABLE team_grants (
  repo_id INTEGER NOT NULL,
  team_id INTEGER NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('read', 'triage', 'write', 'maintain', 'admin')),
  PRIMARY KEY (repo_id, team_id)
);
CREATE INDEX team_grants_team ON team_grants (team_id);
-- Direct grants. refs and paths (JSON arrays, null: every one) narrow writes where the account's
-- other sources give less than write.
CREATE TABLE access (
  repo_id INTEGER NOT NULL,
  account_id INTEGER NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('read', 'triage', 'write', 'maintain', 'admin')),
  refs TEXT,
  paths TEXT,
  PRIMARY KEY (repo_id, account_id)
);
CREATE INDEX access_account ON access (account_id, repo_id);
CREATE TABLE invitations (
  invite_id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('org', 'repo')),
  repo_id INTEGER,
  invitee_id INTEGER NOT NULL,
  role TEXT NOT NULL,
  invited_by INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX invitations_target ON invitations (invitee_id, kind, COALESCE(repo_id, 0));
-- The latest grant version of each agent homed here (account/grant): a seal with an older one is
-- refused (401 grant-stale).
CREATE TABLE grant_versions (
  account_id INTEGER PRIMARY KEY,
  version INTEGER NOT NULL
);
