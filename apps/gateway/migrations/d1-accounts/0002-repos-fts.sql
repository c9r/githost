-- DB_ACCOUNTS v2: repository search (projects/platform/notebooks/search.md, S2). repo_facts is
-- the Registry's (migrations/registry/0002-repo-facts.sql), mirrored; repos_fts indexes its name
-- and description. repos_fts keeps its own content (not external), rowid = repo_facts.id: the
-- mirror upserts with INSERT OR REPLACE, whose implicit delete fires no delete trigger, so the
-- insert trigger deletes the rowid first, and deleting a rowid the table doesn't have is a no-op.
-- Triggers are one line each: statements split at a ';' that ends a line (src/d1migrate.ts).
CREATE TABLE IF NOT EXISTS repo_facts (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  default_branch TEXT,
  pushed_at INTEGER
);
CREATE VIRTUAL TABLE IF NOT EXISTS repos_fts USING fts5(name, description);
CREATE TRIGGER IF NOT EXISTS repos_fts_ai AFTER INSERT ON repo_facts BEGIN DELETE FROM repos_fts WHERE rowid = new.id; INSERT INTO repos_fts (rowid, name, description) VALUES (new.id, new.name, coalesce(new.description, '')); END;
CREATE TRIGGER IF NOT EXISTS repos_fts_au AFTER UPDATE ON repo_facts BEGIN DELETE FROM repos_fts WHERE rowid = old.id; INSERT INTO repos_fts (rowid, name, description) VALUES (new.id, new.name, coalesce(new.description, '')); END;
CREATE TRIGGER IF NOT EXISTS repos_fts_ad AFTER DELETE ON repo_facts BEGIN DELETE FROM repos_fts WHERE rowid = old.id; END;
