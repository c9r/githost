-- "Closes #n" (issues-closing.ts): a range of the default branch to read for closing keywords, as
-- one pusher moved it (`new` widened while it waits, unstarted and the newest), walked a page at a
-- time from its frontier.
CREATE TABLE issue_closing (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_id INTEGER,
  actor_owner_id INTEGER,
  -- The act that moved it (acts): what it closes, it closes as that.
  act INTEGER NOT NULL,
  old TEXT NOT NULL,
  new TEXT NOT NULL,
  -- 1 once a step has begun reading it: from then on a push makes a range of its own.
  started INTEGER NOT NULL DEFAULT 0,
  -- Where the next page walks from (JSON, commit ids): null for `new`.
  start TEXT,
  -- Commits of the current page already handled, oldest first (a step closes at most so many).
  done INTEGER NOT NULL DEFAULT 0,
  -- Failed engine reads in a row, and when the first of them was.
  attempts INTEGER NOT NULL DEFAULT 0,
  failing_since INTEGER
);

-- A commit's close, found by its issue and commit (closedByCommit) without reading every event.
CREATE INDEX issue_events_closed_by ON issue_events (number, json_extract(data, '$.commitOid'))
  WHERE event = 'closed';
