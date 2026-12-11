-- DB_ACCOUNTS: the Registry's read copy (reads.md decisions 1–2). The Registry DO's SQLite is the
-- source of truth; its mirror (src/mirror.ts) copies changed rows here. Same columns, same keys.
CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY,
  login_lc TEXT NOT NULL UNIQUE,
  login TEXT NOT NULL,
  type TEXT NOT NULL,
  owner TEXT,
  site_admin INTEGER NOT NULL DEFAULT 0,
  revoked INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS repos (
  id INTEGER PRIMARY KEY,
  full_name_lc TEXT NOT NULL UNIQUE,
  owner TEXT NOT NULL,
  name TEXT NOT NULL,
  handle TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS grants (
  repo TEXT NOT NULL,
  agent TEXT NOT NULL,
  role TEXT NOT NULL,
  PRIMARY KEY (repo, agent)
);
CREATE INDEX IF NOT EXISTS grants_agent ON grants(agent, repo);
-- Principals (GET /api/agents) read through the same view the Registry has.
CREATE VIEW IF NOT EXISTS agents AS
  SELECT login AS name, CASE type WHEN 'Bot' THEN 'agent' ELSE 'human' END AS kind, site_admin AS admin, revoked, created_at
  FROM accounts WHERE type != 'Organization';
