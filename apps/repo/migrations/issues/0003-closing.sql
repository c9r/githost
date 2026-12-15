-- "Closes #n" (issues-closing.ts): a range of the default branch to read for closing keywords, as
-- one pusher moved it (`new` widened while the range waits), walked a page at a time from `after`.
CREATE TABLE issue_closing (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_id INTEGER,
  actor_owner_id INTEGER,
  -- The act that moved it (acts): what it closes, it closes as that.
  act INTEGER NOT NULL,
  old TEXT NOT NULL,
  new TEXT NOT NULL,
  -- The last commit read (the engine's log cursor); null before the first page.
  after TEXT,
  -- Failed engine reads in a row; past the limit the range is dropped, logged.
  attempts INTEGER NOT NULL DEFAULT 0
);
