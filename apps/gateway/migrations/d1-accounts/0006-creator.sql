-- The Registry's accounts.creator_id (registry v7; V2): an agent's creator. Children of a creator
-- by index (V2-2's cascade pages, an agent's own list of what it made).
ALTER TABLE accounts ADD COLUMN creator_id INTEGER;
CREATE INDEX IF NOT EXISTS accounts_creator ON accounts (creator_id);
