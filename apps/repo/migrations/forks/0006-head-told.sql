-- What each head repository last told this one of itself (forks/head-gone): the event of its own log by
-- which it was deleted or restored. A telling older than that is late, and changes nothing here.
CREATE TABLE fork_heads_told (
  head_repo_id INTEGER PRIMARY KEY,
  seq INTEGER NOT NULL
);
