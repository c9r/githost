-- The threads aspect: the notification list (the gateway's inbox baseline and 0002–0006, fresh at
-- 0001). A thread is keyed like the slot that rings it (`<repoId>|<Type>|<id>`, `0|…` for a subject
-- with no repository, `account|<Type>|<event>` for an account notice). repo, subject, actor and
-- watch are the contract's shapes as JSON; repo_id is the repository's, for the list's filter.
CREATE TABLE threads (
  thread_id INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT NOT NULL UNIQUE,
  repo_id INTEGER,
  repo TEXT,
  subject TEXT NOT NULL,
  reason TEXT NOT NULL,
  unread INTEGER NOT NULL DEFAULT 1,
  done INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  last_read_at INTEGER,
  actor TEXT,
  retired_mention_id INTEGER,
  watch TEXT
);
CREATE INDEX threads_list ON threads (done, updated_at, thread_id);
CREATE INDEX threads_repo ON threads (repo_id, updated_at);
CREATE INDEX threads_updated ON threads (updated_at);
-- Events seen, so a redelivery changes nothing (queues are at least once); forgotten after a week.
CREATE TABLE seen (
  event TEXT PRIMARY KEY,
  at INTEGER NOT NULL
);
CREATE INDEX seen_at ON seen (at);
-- Read markers for things that aren't threads (the home feed, a project's record).
CREATE TABLE marks (
  thing TEXT PRIMARY KEY,
  at INTEGER NOT NULL
);
