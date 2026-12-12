-- Overlap and watches (V3; src/overlap/store.ts, docs/API.md "Overlaps"). Derived state: none of
-- it is exported (repo/export.ts NOT_EXPORTED); each branch's next push builds its rows again.

-- The paths each active branch or pull request changes, relative to its base, accumulated across
-- its pushes: one row per (ref, path). `ref` is refs/heads/<branch> or refs/pull/<n>/head (a
-- refs/for pull request). `agent` last changed the path there; `author` is who it works for
-- (the agent's owner, or the person). `pr` is set for refs/pull rows; a branch's pull request is
-- read from reviews.head_ref when needed.
CREATE TABLE branch_paths (
  ref TEXT NOT NULL,
  path TEXT NOT NULL,
  author TEXT NOT NULL,
  agent TEXT NOT NULL,
  agent_kind TEXT NOT NULL,
  pr INTEGER,
  last_push_at INTEGER NOT NULL,
  PRIMARY KEY (ref, path)
);
CREATE INDEX branch_paths_path ON branch_paths(path);
CREATE INDEX branch_paths_agent ON branch_paths(agent_kind, agent);
CREATE INDEX branch_paths_at ON branch_paths(last_push_at);

-- A push's paths, written in its ref update's transaction and folded into branch_paths by the
-- alarm (the index step), so the push itself writes one row per ref (≤ 21).
CREATE TABLE branch_paths_pending (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  ref TEXT NOT NULL,
  oid TEXT NOT NULL,
  before TEXT NOT NULL,
  paths TEXT,
  truncated INTEGER NOT NULL DEFAULT 0,
  reverted TEXT NOT NULL DEFAULT '[]',
  actor TEXT NOT NULL,
  default_branch INTEGER NOT NULL DEFAULT 0,
  at INTEGER NOT NULL
);

-- collab.overlap's dedup: the paths a pair of refs last shared when the event went out. A new
-- event goes only when they share a path that isn't here.
CREATE TABLE overlap_seen (
  a TEXT NOT NULL,
  b TEXT NOT NULL,
  paths TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (a, b)
);
CREATE INDEX overlap_seen_b ON overlap_seen(b);

-- collab.watched_path_changed in flight: one row per default-branch push that changed a watched
-- path, paged over the agents with active work (`after`: the last agent named).
CREATE TABLE watch_pages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ref TEXT NOT NULL,
  before TEXT NOT NULL,
  oid TEXT NOT NULL,
  paths TEXT NOT NULL,
  actor TEXT NOT NULL,
  after TEXT NOT NULL DEFAULT '',
  page INTEGER NOT NULL DEFAULT 0,
  at INTEGER NOT NULL
);
