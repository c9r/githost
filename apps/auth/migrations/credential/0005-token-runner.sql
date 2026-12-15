-- The runners a personal token of this account registered, for this person or an organization, so they
-- can be found once it's revoked: revoking it leaves them working. A session a token opened counts as
-- that token. Runners registered before this table have no row.
CREATE TABLE TokenRunner (
  tokenId TEXT NOT NULL,
  ownerId INTEGER NOT NULL,
  runnerId TEXT NOT NULL,
  -- As it was registered: a runner isn't renamed.
  name TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (tokenId, runnerId)
) STRICT, WITHOUT ROWID;
