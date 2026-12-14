-- The account aspect of the Account Domain (src/account/): the account itself, one row per object.
-- Its directory is domain-account/ because the old Account class's frozen migrations hold
-- account/ until that class is deleted at the switch; the aspect's name is "account".
CREATE TABLE Account (
  accountId INTEGER PRIMARY KEY NOT NULL,
  login TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('User', 'Organization', 'Bot')),
  name TEXT NOT NULL,
  bio TEXT NOT NULL,
  siteAdmin INTEGER NOT NULL CHECK (siteAdmin IN (0, 1)),
  -- An organization's base role for its members' repositories; null for users and agents.
  baseRole TEXT,
  -- An agent's owner (a person or an organization), set at creation and never changed; null for
  -- people and organizations.
  ownerId INTEGER,
  createdAt INTEGER NOT NULL,
  revokedAt INTEGER,
  retiredAt INTEGER
) STRICT;
