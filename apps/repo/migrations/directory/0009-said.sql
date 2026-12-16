-- The newest thing each agent said (status.seq), 0 for one that hasn't: the lists of agents at work
-- read whoever spoke last first, each page an index range. Nothing is filled in for what was said
-- before this: those agents come after the others until they next speak.
ALTER TABLE accounts ADD COLUMN said_seq INTEGER NOT NULL DEFAULT 0;
DROP INDEX accounts_creator;
CREATE INDEX accounts_creator ON accounts (json_extract(chain, '$[0]'), said_seq, account_id)
  WHERE chain IS NOT NULL AND retired_at IS NULL;
DROP INDEX accounts_working;
CREATE INDEX accounts_working ON accounts (owner_id, said_seq, account_id)
  WHERE kind = 'Bot' AND retired_at IS NULL;
