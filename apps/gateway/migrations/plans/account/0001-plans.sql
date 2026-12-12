-- Plans (src/plans): an account's plan, its usage and what it has been told. The Account DO of
-- the account that owns repositories (a person or an org). Empty unless PLANS is configured.

-- The account's plan (NULL: the configured default), its live storage total, and the highest
-- storage warning level it has crossed (0, 80, 100), which falls back only well below a level.
CREATE TABLE IF NOT EXISTS plans_account (
  account TEXT NOT NULL PRIMARY KEY,
  plan TEXT,
  source TEXT,
  reason TEXT,
  changed_at INTEGER,
  storage_bytes INTEGER NOT NULL DEFAULT 0,
  storage_level INTEGER NOT NULL DEFAULT 0
) STRICT;

-- Minutes by month (UTC "YYYY-MM") and kind: "ci" (CI job minutes, the plan's limit) and
-- "engine" (git engine time pushes caused: an operator's figure, never a limit).
CREATE TABLE IF NOT EXISTS plans_usage (
  account TEXT NOT NULL,
  period TEXT NOT NULL,
  kind TEXT NOT NULL,
  minutes INTEGER NOT NULL,
  PRIMARY KEY (account, period, kind)
) STRICT;

-- CI charges applied, by key: a repeated charge applies once.
CREATE TABLE IF NOT EXISTS plans_charges (
  account TEXT NOT NULL,
  key TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (account, key)
) STRICT;
CREATE INDEX IF NOT EXISTS plans_charges_at ON plans_charges (account, at);

-- Each repository's live pack bytes as its Repo DO last reported them (ordered by its seq), and
-- its name then (for "the largest repositories" in a storage refusal).
CREATE TABLE IF NOT EXISTS plans_repo_storage (
  account TEXT NOT NULL,
  repo TEXT NOT NULL,
  name TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  PRIMARY KEY (account, repo)
) STRICT;
CREATE INDEX IF NOT EXISTS plans_repo_storage_bytes ON plans_repo_storage (account, bytes);

-- Each repository's last push: what its engine's idle tail has already been counted to.
CREATE TABLE IF NOT EXISTS plans_engine (
  account TEXT NOT NULL,
  repo TEXT NOT NULL,
  last_push_at INTEGER NOT NULL,
  PRIMARY KEY (account, repo)
) STRICT;

-- Warnings sent to the account's inbox, by key ("ci:80:2026-12", "storage:100:<n>"): each once.
CREATE TABLE IF NOT EXISTS plans_notices (
  account TEXT NOT NULL,
  key TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (account, key)
) STRICT;
