-- When an agent was revoked, until it's restored; null for everyone else. Its home is told a grant that
-- allows nothing (account/grant), so it can't work or answer, and the lists of agents at work leave it
-- out as they do the retired. Nothing is filled in for one revoked before this: it stays listed until
-- its next grant.
ALTER TABLE accounts ADD COLUMN revoked_at INTEGER;
DROP INDEX accounts_creator;
CREATE INDEX accounts_creator ON accounts (json_extract(chain, '$[0]'), said_seq, account_id)
  WHERE chain IS NOT NULL AND retired_at IS NULL AND revoked_at IS NULL;
DROP INDEX accounts_working;
CREATE INDEX accounts_working ON accounts (owner_id, said_seq, account_id)
  WHERE kind = 'Bot' AND retired_at IS NULL AND revoked_at IS NULL;
