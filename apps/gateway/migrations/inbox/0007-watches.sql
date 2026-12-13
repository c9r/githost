-- Inbox aspect "inbox" v7 (src/watches/store.ts): watches and read markers, the principal's own.

-- A watch thread's state (reason `watch`): the range and paths it covers since it last rang, as
-- JSON {ref, before, after, paths, total}. A match while the thread is unread widens it here
-- without ringing again (events/inbox.ts deliver).
ALTER TABLE threads ADD COLUMN watch TEXT;

-- This principal's watches, across repositories (GET /user/watches): a copy of the Repo DO's
-- rows, written by the same PUT and DELETE, with when each last rang.
CREATE TABLE watches (
  repo_name TEXT NOT NULL,
  id TEXT NOT NULL,
  repo TEXT NOT NULL,
  ref TEXT NOT NULL,
  paths TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_rang_at INTEGER,
  PRIMARY KEY (repo_name, id)
);

-- Read markers: when this principal last looked at a thing that isn't a thread (the Record home
-- of a project, `record:<repo id>/<project>`). Only ever moves forward.
CREATE TABLE marks (
  thing TEXT PRIMARY KEY,
  at INTEGER NOT NULL
);
