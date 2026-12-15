-- Received invitations (a home's view of the invitations its accounts hold elsewhere): each
-- inviting Tenant tells the invitee's home, through the same outbox as sources (`invited`,
-- `uninvited`), so an invitee can list what it has received and accept at the Tenant that made it.
-- An invitation replaces one for the same target at the same Tenant (the sender's own rule).
CREATE TABLE received_invitations (
  account_id INTEGER NOT NULL,
  tenant_id INTEGER NOT NULL,
  invite_id INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('org', 'repo')),
  repo_id INTEGER,
  role TEXT NOT NULL,
  invited_by INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, tenant_id, invite_id)
);
CREATE UNIQUE INDEX received_invitations_target
  ON received_invitations (account_id, tenant_id, kind, COALESCE(repo_id, 0));
CREATE INDEX received_invitations_created ON received_invitations (account_id, created_at, tenant_id, invite_id);
