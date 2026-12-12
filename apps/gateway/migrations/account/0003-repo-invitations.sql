-- Repository invitations this account holds (threat review H6): its own, and its agents', which an
-- owner answers for them. GET and PATCH /user/repository_invitations read them here, and the
-- repository's DO keeps the grant. One per repository and invitee.
CREATE TABLE repo_invitations_in (
  id INTEGER PRIMARY KEY,
  repo_lc TEXT NOT NULL,
  repo TEXT NOT NULL,
  repo_id INTEGER NOT NULL,
  invitee TEXT NOT NULL,
  invitee_id INTEGER NOT NULL,
  invitee_type TEXT NOT NULL,
  -- The invitee's owner (an agent's), who holds a copy too; null for people.
  owner TEXT,
  role TEXT NOT NULL,
  inviter TEXT NOT NULL,
  inviter_id INTEGER,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  UNIQUE (repo_lc, invitee_id)
);
CREATE INDEX repo_invitations_in_expires ON repo_invitations_in(expires_at);
