-- Repository invitations (threat review H6): an admin's PUT collaborator invites anyone it may not
-- add at once, and the invitee accepts or declines. One pending invitation per login. Each holds
-- what accepting grants: the role and ref patterns, and the invitee's account id.
CREATE TABLE repo_invitations (
  id INTEGER PRIMARY KEY,
  login_lc TEXT NOT NULL UNIQUE,
  login TEXT NOT NULL,
  type TEXT NOT NULL,
  account_id INTEGER NOT NULL,
  -- An agent's owner (login), who holds a copy of the invitation and may answer it for the agent.
  owner TEXT,
  role TEXT NOT NULL,
  refs TEXT,
  inviter TEXT NOT NULL,
  inviter_id INTEGER,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
-- When each invitation was made, for the cap on new ones per day; rows older than a day are pruned.
CREATE TABLE repo_invitations_made (at INTEGER NOT NULL);
CREATE INDEX repo_invitations_made_at ON repo_invitations_made(at);
