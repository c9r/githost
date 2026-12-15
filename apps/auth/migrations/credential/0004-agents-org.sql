-- The organization whose agents a fine-grained token manages ("agents: write"); NULL: none, as for
-- every token from before.
ALTER TABLE Token ADD COLUMN agentsOrg INTEGER;

-- The agents a personal token of this account made, or issued a token for, so they can be found once
-- it's revoked: revoking it leaves them working. A session a token opened counts as that token.
-- Agents made before this table have no row.
CREATE TABLE TokenAgent (
  tokenId TEXT NOT NULL,
  agentId INTEGER NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (tokenId, agentId)
) STRICT, WITHOUT ROWID;
