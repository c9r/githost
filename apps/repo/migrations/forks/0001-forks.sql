-- The forks aspect (forks.md): this repository's network, and its direct forks.

-- The network this repository is in: one row once it has a parent or a fork. Its id is the
-- network's root repository's id, which names the ledger (NetworkDomain `n<id>`).
CREATE TABLE fork_network (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  network_id INTEGER NOT NULL
);

-- This repository's direct forks, newest first by (created_at, repo_id): the list's keyset.
-- `visibility` as at creation: the list shows public forks and the caller's own.
CREATE TABLE forks (
  repo_id INTEGER PRIMARY KEY,
  owner_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  visibility TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX forks_created ON forks (created_at DESC, repo_id DESC);
