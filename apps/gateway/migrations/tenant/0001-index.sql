-- Tenant aspect "tenant" v1 (src/tenant.ts; program reads.md "Tenants: complete isolation"): the
-- tenant's own index, what the Index DO held for everyone, for this tenant's repositories alone.
-- Rows are keyed by the repository's id (`rid`, the Registry's, never reused), so a repository
-- recreated under an old name is another row, and nothing global (no other tenant's rows, no site
-- admins) is here. Written only by the `index` consumer (ingest) and the backfill from the Index.

-- The tenant's repositories: summary, visibility, and how far its events have been applied.
CREATE TABLE IF NOT EXISTS repos (
  id INTEGER PRIMARY KEY,
  repo TEXT NOT NULL,
  owner TEXT NOT NULL,
  created_at INTEGER,
  visibility TEXT NOT NULL DEFAULT 'private',
  head TEXT,
  refs INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER,
  last_push TEXT,
  open_reviews INTEGER NOT NULL DEFAULT 0,
  state_v INTEGER NOT NULL DEFAULT 0,
  seen_seq INTEGER NOT NULL DEFAULT 0,
  deleted INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS repos_repo ON repos(repo);
CREATE INDEX IF NOT EXISTS repos_lc ON repos(lower(repo));
CREATE INDEX IF NOT EXISTS repos_owner ON repos(owner, repo);
-- Direct grants (old role names: reader, writer, admin; null once removed, kept for its seq).
CREATE TABLE IF NOT EXISTS access (
  rid INTEGER NOT NULL,
  login TEXT NOT NULL,
  role TEXT,
  refs TEXT,
  seq INTEGER NOT NULL,
  PRIMARY KEY (rid, login)
);
CREATE INDEX IF NOT EXISTS access_login ON access(login, rid);
-- The tenant's own account and its Bots (a User administers its Bots' repositories).
CREATE TABLE IF NOT EXISTS accounts (
  login TEXT PRIMARY KEY,
  id INTEGER,
  type TEXT,
  bot_owner TEXT,
  seq INTEGER NOT NULL
);
-- An organization tenant's members (owners are "admin"; null once gone), base role, teams.
CREATE TABLE IF NOT EXISTS org_members (login TEXT PRIMARY KEY, role TEXT, seq INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS org_base (id INTEGER PRIMARY KEY CHECK (id = 1), base TEXT, seq INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS teams (tid INTEGER PRIMARY KEY, slug TEXT, deleted INTEGER NOT NULL DEFAULT 0, seq INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS team_members (tid INTEGER NOT NULL, login TEXT NOT NULL, present INTEGER NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (tid, login));
CREATE INDEX IF NOT EXISTS team_members_login ON team_members(login, tid);
CREATE TABLE IF NOT EXISTS team_grants (rid INTEGER NOT NULL, tid INTEGER NOT NULL, role TEXT, seq INTEGER NOT NULL, PRIMARY KEY (rid, tid));
CREATE INDEX IF NOT EXISTS team_grants_team ON team_grants(tid);
-- The feed: slim rows (src/events/index-do.ts slimData); `seq` is the cursor. `tenant` is the
-- repository's tenant: this one's own, or (step 3) another's, fed for a person's view.
CREATE TABLE IF NOT EXISTS feed (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant INTEGER NOT NULL,
  rid INTEGER NOT NULL,
  repo TEXT NOT NULL,
  repo_seq INTEGER NOT NULL,
  type TEXT NOT NULL,
  agent TEXT NOT NULL,
  agent_id INTEGER,
  kind TEXT NOT NULL,
  at INTEGER NOT NULL,
  data TEXT NOT NULL,
  UNIQUE (rid, repo_seq)
);
CREATE INDEX IF NOT EXISTS feed_agent ON feed(agent, seq);
CREATE INDEX IF NOT EXISTS feed_agent_id_at ON feed(agent_id, type, at) WHERE agent_id IS NOT NULL;
-- The 90-day window: `through` is the highest seq deleted (a cursor below it answers 410).
CREATE TABLE IF NOT EXISTS feed_window (id INTEGER PRIMARY KEY CHECK (id = 1), through INTEGER NOT NULL, at INTEGER NOT NULL);
-- Reviews and pull requests, open and closed (closed ones go 90 days after their last update).
CREATE TABLE IF NOT EXISTS review_index (
  rid INTEGER NOT NULL,
  tenant INTEGER NOT NULL,
  repo TEXT NOT NULL,
  kind TEXT NOT NULL,
  number INTEGER NOT NULL,
  state TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  data TEXT NOT NULL,
  v INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (rid, kind, number)
);
CREATE INDEX IF NOT EXISTS review_index_state ON review_index(state, updated_at);
CREATE INDEX IF NOT EXISTS review_index_closed ON review_index(updated_at) WHERE state IN ('closed', 'merged');
-- Small facts about this object: its tenant id, the backfill's progress.
CREATE TABLE IF NOT EXISTS tenant_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
