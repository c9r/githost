-- The caps aspect of the Account Domain (src/caps/, docs/using/limits.md).
-- Cap: a cap a site administrator raised (or set back) for this account; no row means the default.
CREATE TABLE Cap (
  accountId INTEGER NOT NULL,
  name TEXT NOT NULL,
  cap INTEGER NOT NULL,
  PRIMARY KEY (accountId, name)
) STRICT;
-- CapChange: every change, kept: who made it, why and when. `cap` null: set back to the default.
CREATE TABLE CapChange (
  accountId INTEGER NOT NULL,
  name TEXT NOT NULL,
  cap INTEGER,
  byId INTEGER NOT NULL,
  byLogin TEXT NOT NULL,
  reason TEXT,
  at INTEGER NOT NULL
) STRICT;
CREATE INDEX CapChangeAt ON CapChange (accountId, at);
CREATE INDEX CapChangeName ON CapChange (accountId, name, at);
