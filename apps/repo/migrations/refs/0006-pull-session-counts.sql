-- Provenance for pull requests: how many sessions each pull has been given, all told. pull_sessions
-- keeps the newest 20 (provenance-sql.ts MAX_PULL_SESSIONS); this count says how many there were,
-- so a read reports the ones dropped rather than hiding them.
CREATE TABLE pull_session_counts (
  number INTEGER PRIMARY KEY,
  total INTEGER NOT NULL
);
