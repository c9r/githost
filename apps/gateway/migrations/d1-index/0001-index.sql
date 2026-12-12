-- DB_INDEX: the cross-repository index's read copy (program reads.md). The Index DO's SQLite is the
-- source of truth (src/events/index-do.ts); its mirror (src/mirror.ts) copies changed rows here,
-- same columns and keys, so its read SQL runs here unchanged. Every row carries its repository id
-- (`rid`) already: the DO mirrors only once its rid backfill is done.
CREATE TABLE IF NOT EXISTS feed (
  seq INTEGER PRIMARY KEY,
  repo TEXT NOT NULL,
  repo_seq INTEGER NOT NULL,
  type TEXT NOT NULL,
  agent TEXT NOT NULL,
  kind TEXT NOT NULL,
  at INTEGER NOT NULL,
  data TEXT NOT NULL,
  agent_id INTEGER,
  rid INTEGER
);
CREATE INDEX IF NOT EXISTS feed_repo ON feed(repo, seq);
CREATE INDEX IF NOT EXISTS feed_agent ON feed(agent, seq);
CREATE INDEX IF NOT EXISTS feed_rid ON feed(rid, seq);
CREATE INDEX IF NOT EXISTS feed_agent_id_at ON feed(agent_id, type, at) WHERE agent_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS feed_agent_at ON feed(agent, type, at);
CREATE TABLE IF NOT EXISTS repos (
  repo TEXT PRIMARY KEY,
  created_at INTEGER,
  visibility TEXT NOT NULL DEFAULT 'private',
  head TEXT,
  refs INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER,
  last_push TEXT,
  open_reviews INTEGER NOT NULL DEFAULT 0,
  state_v INTEGER NOT NULL DEFAULT 0,
  owner TEXT,
  seen_seq INTEGER NOT NULL DEFAULT 0,
  gone_seq INTEGER NOT NULL DEFAULT 0,
  id INTEGER,
  gone_id INTEGER
);
CREATE INDEX IF NOT EXISTS repos_visibility ON repos(visibility, repo);
CREATE INDEX IF NOT EXISTS repos_owner ON repos(owner, repo);
CREATE INDEX IF NOT EXISTS repos_lc ON repos(lower(repo));
CREATE INDEX IF NOT EXISTS repos_id ON repos(id);
CREATE TABLE IF NOT EXISTS access (
  repo TEXT NOT NULL,
  login TEXT NOT NULL,
  role TEXT,
  refs TEXT,
  seq INTEGER NOT NULL,
  rid INTEGER,
  PRIMARY KEY (repo, login)
);
CREATE INDEX IF NOT EXISTS access_login ON access(login, repo);
CREATE INDEX IF NOT EXISTS access_rid ON access(rid, login);
CREATE TABLE IF NOT EXISTS review_index (
  repo TEXT NOT NULL,
  kind TEXT NOT NULL,
  number INTEGER NOT NULL,
  state TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  data TEXT NOT NULL,
  v INTEGER NOT NULL DEFAULT 0,
  rid INTEGER,
  PRIMARY KEY (repo, kind, number)
);
CREATE INDEX IF NOT EXISTS review_index_state ON review_index(state, updated_at);
CREATE INDEX IF NOT EXISTS review_index_rid ON review_index(rid);
CREATE TABLE IF NOT EXISTS accounts (login TEXT PRIMARY KEY, id INTEGER, type TEXT, site_admin INTEGER NOT NULL DEFAULT 0, seq INTEGER NOT NULL, bot_owner TEXT);
CREATE INDEX IF NOT EXISTS accounts_bot_owner ON accounts(bot_owner) WHERE bot_owner IS NOT NULL;
CREATE TABLE IF NOT EXISTS org_members (org TEXT NOT NULL, login TEXT NOT NULL, role TEXT, seq INTEGER NOT NULL, PRIMARY KEY (org, login));
CREATE INDEX IF NOT EXISTS org_members_login ON org_members(login, org);
CREATE TABLE IF NOT EXISTS org_base (org TEXT PRIMARY KEY, base TEXT, seq INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS teams (org TEXT NOT NULL, tid INTEGER NOT NULL, slug TEXT, deleted INTEGER NOT NULL DEFAULT 0, seq INTEGER NOT NULL, PRIMARY KEY (org, tid));
CREATE TABLE IF NOT EXISTS team_members (org TEXT NOT NULL, tid INTEGER NOT NULL, login TEXT NOT NULL, present INTEGER NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (org, tid, login));
CREATE INDEX IF NOT EXISTS team_members_login ON team_members(login, org, tid);
CREATE TABLE IF NOT EXISTS team_grants (repo TEXT NOT NULL, tid INTEGER NOT NULL, org TEXT NOT NULL, role TEXT, seq INTEGER NOT NULL, rid INTEGER, PRIMARY KEY (repo, tid));
CREATE INDEX IF NOT EXISTS team_grants_team ON team_grants(org, tid);
CREATE INDEX IF NOT EXISTS team_grants_rid ON team_grants(rid);
