-- Who may start agents on a computer (program projects/product/notebooks/runners.md, "Where a new agent
-- runs, and who decides"): whoever registered it always, and the accounts on its list, which only they
-- add to. Kept with the machine, not in a grant, because a start costs the computer's person their
-- machine, and an agent with no grant may do all its owner's roles allow.
--
-- RunnerAllowed: the list as it stands. RunnerAllowedChange: every add and removal, who made it,
-- through what (a personal token's id, or "session"), and when, so the history can move to the record
-- of access (projects/product/issues/who-gave-access.md).
CREATE TABLE RunnerAllowed (
  accountId INTEGER NOT NULL,
  runnerId TEXT NOT NULL,
  allowedId INTEGER NOT NULL,
  addedBy INTEGER NOT NULL,
  addedAt INTEGER NOT NULL,
  PRIMARY KEY (accountId, runnerId, allowedId)
) STRICT;

CREATE TABLE RunnerAllowedChange (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  accountId INTEGER NOT NULL,
  runnerId TEXT NOT NULL,
  allowedId INTEGER NOT NULL,
  change TEXT NOT NULL CHECK (change IN ('added', 'removed')),
  changedBy INTEGER NOT NULL,
  through TEXT NOT NULL,
  at INTEGER NOT NULL
) STRICT;
CREATE INDEX RunnerAllowedChangeRunner ON RunnerAllowedChange (accountId, runnerId, seq);
