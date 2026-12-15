-- A fact store (program design/directory.md; registry-design.md "Facts: off the shared
-- database"): public repositories' search facts, their FTS index and recency, and accounts'
-- reach. Written only by the Tenant's alarm (repo's facts-d1), read by the fronts. Derived: a
-- Tenant can rebuild its rows, so a lost write is redone, never repaired by hand.

-- The newest facts of each public repository, by state_v (facts) and vis_seq (visibility): a
-- late or repeated write can't move a row back.
CREATE TABLE repo_facts (
  id INTEGER PRIMARY KEY,
  tenant INTEGER NOT NULL,
  owner_lc TEXT NOT NULL,
  name TEXT NOT NULL,
  full_name TEXT NOT NULL,
  description TEXT,
  default_branch TEXT,
  pushed_at INTEGER,
  created_at INTEGER NOT NULL,
  state_v INTEGER NOT NULL DEFAULT 0,
  vis_seq INTEGER NOT NULL DEFAULT 0,
  public INTEGER NOT NULL CHECK (public IN (0, 1))
);
CREATE INDEX repo_facts_tenant ON repo_facts (tenant);

CREATE VIRTUAL TABLE repos_fts USING fts5(name, description, content='repo_facts', content_rowid='id');
CREATE TRIGGER repo_facts_ai AFTER INSERT ON repo_facts BEGIN INSERT INTO repos_fts (rowid, name, description) VALUES (new.id, new.name, new.description); END;
CREATE TRIGGER repo_facts_ad AFTER DELETE ON repo_facts BEGIN INSERT INTO repos_fts (repos_fts, rowid, name, description) VALUES ('delete', old.id, old.name, old.description); END;
CREATE TRIGGER repo_facts_au AFTER UPDATE OF name, description ON repo_facts BEGIN INSERT INTO repos_fts (repos_fts, rowid, name, description) VALUES ('delete', old.id, old.name, old.description); INSERT INTO repos_fts (rowid, name, description) VALUES (new.id, new.name, new.description); END;

-- The administrators' recency walk: the newest push, else the creation.
CREATE TABLE repo_recency (id INTEGER PRIMARY KEY, at INTEGER NOT NULL);
CREATE INDEX repo_recency_at ON repo_recency (at, id);
CREATE TRIGGER repo_recency_ai AFTER INSERT ON repo_facts BEGIN INSERT OR REPLACE INTO repo_recency (id, at) VALUES (new.id, coalesce(new.pushed_at, new.created_at)); END;
CREATE TRIGGER repo_recency_au AFTER UPDATE OF pushed_at ON repo_facts BEGIN INSERT OR REPLACE INTO repo_recency (id, at) VALUES (new.id, coalesce(new.pushed_at, new.created_at)); END;
CREATE TRIGGER repo_recency_ad AFTER DELETE ON repo_facts BEGIN DELETE FROM repo_recency WHERE id = old.id; END;

-- The schema guard (src/d1.ts `write`): its insert fails this named CHECK while D1 is behind the
-- code's migrations, rolling the batch back. Nothing is ever stored here.
CREATE TABLE refusals (
  reason TEXT NOT NULL,
  CONSTRAINT refused_upgrading CHECK (reason != 'upgrading')
);

-- How many repositories each account reaches, per tenant, for the administrators' agents view.
CREATE TABLE account_reach (
  id INTEGER PRIMARY KEY,
  tenant INTEGER NOT NULL,
  repos INTEGER NOT NULL,
  at INTEGER NOT NULL
);
