-- The account aspect of the Account Domain (src/account/): the account itself, one row per object.
-- (The gateway kept it in domain-account/ beside the old Account class; auth has no old class.)
CREATE TABLE Account (
  accountId INTEGER PRIMARY KEY NOT NULL,
  login TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('User', 'Organization', 'Bot')),
  name TEXT NOT NULL,
  bio TEXT NOT NULL,
  siteAdmin INTEGER NOT NULL CHECK (siteAdmin IN (0, 1)),
  -- An agent's owner (a person or an organization), set at creation and never changed; null for
  -- people and organizations.
  ownerId INTEGER,
  createdAt INTEGER NOT NULL,
  revokedAt INTEGER,
  retiredAt INTEGER,
  -- An agent, and only an agent, has an owner: the kind is checked here as well as in its type.
  CHECK ((type = 'Bot') = (ownerId IS NOT NULL))
) STRICT;
