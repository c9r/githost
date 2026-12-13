-- Tenant aspect "tenant" v10: the repository count last sent to the Registry for each login, and
-- when. sendReach leaves out a count equal to the one sent within a day, so a page whose counts
-- haven't changed makes no Registry call; a day bounds how long a count the Registry lost (an
-- account deleted and made again) can stay missing.
CREATE TABLE IF NOT EXISTS reach_sent (
  login TEXT PRIMARY KEY,
  repos INTEGER NOT NULL,
  at INTEGER NOT NULL
);
