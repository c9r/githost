-- When a session's conversation began, for one that goes on with an earlier one (it resumed a session,
-- or Claude Code copied one): its transcript may hold what was said then, or a summary of it, so whoever
-- came to be above the agent since doesn't read it. No row: it began when the session started.
CREATE TABLE SessionFrom (
  accountId INTEGER NOT NULL,
  session TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (accountId, session)
) WITHOUT ROWID;
