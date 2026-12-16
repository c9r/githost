-- When an agent retired (account/retired); null for everyone else. Its row stays, for what it did
-- and said. The lists of agents at work read ranges that leave the retired out, so a page costs
-- what it holds however many an owner has retired.
ALTER TABLE accounts ADD COLUMN retired_at INTEGER;
DROP INDEX accounts_creator;
CREATE INDEX accounts_creator ON accounts (json_extract(chain, '$[0]'), account_id)
  WHERE chain IS NOT NULL AND retired_at IS NULL;
CREATE INDEX accounts_working ON accounts (owner_id, account_id)
  WHERE kind = 'Bot' AND retired_at IS NULL;
