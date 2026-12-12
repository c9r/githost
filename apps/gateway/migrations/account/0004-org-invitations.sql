-- Organization invitations (threat review H6), as repository ones (0003, access/0002): an org's
-- owners invite, and the invitee accepts or declines. In the org's DO, what accepting grants and a
-- log of when each was made (at most 50 new a day); in the invitee's (and an agent's owner's) DO,
-- a copy, read by GET /user/memberships/orgs. One per org and invitee.
CREATE TABLE org_invitations (
  id INTEGER PRIMARY KEY,
  login_lc TEXT NOT NULL UNIQUE,
  login TEXT NOT NULL,
  type TEXT NOT NULL,
  account_id INTEGER NOT NULL,
  owner TEXT,
  role TEXT NOT NULL,
  inviter TEXT NOT NULL,
  inviter_id INTEGER,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE org_invitations_made (at INTEGER NOT NULL);
CREATE INDEX org_invitations_made_at ON org_invitations_made(at);
CREATE TABLE org_invitations_in (
  id INTEGER PRIMARY KEY,
  org_lc TEXT NOT NULL,
  org TEXT NOT NULL,
  org_id INTEGER NOT NULL,
  invitee TEXT NOT NULL,
  invitee_id INTEGER NOT NULL,
  invitee_type TEXT NOT NULL,
  owner TEXT,
  role TEXT NOT NULL,
  inviter TEXT NOT NULL,
  inviter_id INTEGER,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  UNIQUE (org_lc, invitee_id)
);
CREATE INDEX org_invitations_in_expires ON org_invitations_in(expires_at);
