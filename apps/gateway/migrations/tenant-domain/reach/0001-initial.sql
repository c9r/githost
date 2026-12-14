-- The reach aspect: the facts the one rule reads (src/auth/reach.ts). Logins are stored
-- lowercased. A row exists only while its fact holds: removing a member removes its team
-- memberships, and removing a team removes its members and grants, in the same transaction
-- (tenant/reach/reach-sql.ts), so the rule reads no tombstones.
CREATE TABLE orgMembers (
  tenantId INTEGER NOT NULL,
  login TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner', 'member')),
  PRIMARY KEY (tenantId, login)
);
CREATE TABLE orgBase (
  tenantId INTEGER PRIMARY KEY,
  base TEXT CHECK (base IN ('read', 'triage', 'write', 'maintain', 'admin'))
);
CREATE TABLE teams (
  tenantId INTEGER NOT NULL,
  teamId INTEGER NOT NULL,
  slug TEXT NOT NULL,
  PRIMARY KEY (tenantId, teamId)
);
CREATE TABLE teamMembers (
  tenantId INTEGER NOT NULL,
  teamId INTEGER NOT NULL,
  login TEXT NOT NULL,
  PRIMARY KEY (tenantId, teamId, login)
);
CREATE INDEX teamMembers_login ON teamMembers (tenantId, login, teamId);
CREATE TABLE teamGrants (
  tenantId INTEGER NOT NULL,
  repoId INTEGER NOT NULL,
  teamId INTEGER NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('read', 'triage', 'write', 'maintain', 'admin')),
  PRIMARY KEY (tenantId, repoId, teamId)
);
CREATE INDEX teamGrants_team ON teamGrants (tenantId, teamId);
CREATE TABLE access (
  tenantId INTEGER NOT NULL,
  repoId INTEGER NOT NULL,
  login TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('read', 'triage', 'write', 'maintain', 'admin')),
  PRIMARY KEY (tenantId, repoId, login)
);
CREATE INDEX access_login ON access (tenantId, login, repoId);
-- Site administrators: filled in the acceptance tenant only, the one they read through.
CREATE TABLE siteAdmins (
  tenantId INTEGER NOT NULL,
  login TEXT NOT NULL,
  PRIMARY KEY (tenantId, login)
);
