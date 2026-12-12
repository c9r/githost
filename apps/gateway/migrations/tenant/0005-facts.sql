-- Tenant v5 (step 4, search facts): a repository's description here, beside what the tenant already
-- keeps (head = the default branch, updated_at = the last ref update), and search_fts over the
-- name and description of the tenant's own repositories and those fed to its people (view_repos;
-- a repository id is in one or the other, never both). Triggers keep it; while tenant_meta has `facts_after`,
-- the alarm fills existing descriptions from the directory (DB_ACCOUNTS repo_facts) a page per alarm.
ALTER TABLE repos ADD COLUMN description TEXT;
ALTER TABLE view_repos ADD COLUMN description TEXT;
CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(name, description);
CREATE TRIGGER IF NOT EXISTS repos_fts_ai AFTER INSERT ON repos BEGIN
  INSERT INTO search_fts (rowid, name, description) SELECT new.id, substr(new.repo, instr(new.repo, '/') + 1), new.description WHERE new.deleted = 0;
END;
CREATE TRIGGER IF NOT EXISTS repos_fts_au AFTER UPDATE OF repo, description, deleted ON repos BEGIN
  DELETE FROM search_fts WHERE rowid = old.id;
  INSERT INTO search_fts (rowid, name, description) SELECT new.id, substr(new.repo, instr(new.repo, '/') + 1), new.description WHERE new.deleted = 0;
END;
CREATE TRIGGER IF NOT EXISTS repos_fts_ad AFTER DELETE ON repos BEGIN
  DELETE FROM search_fts WHERE rowid = old.id;
END;
CREATE TRIGGER IF NOT EXISTS view_repos_fts_ai AFTER INSERT ON view_repos BEGIN
  INSERT INTO search_fts (rowid, name, description) VALUES (new.rid, substr(new.repo, instr(new.repo, '/') + 1), new.description);
END;
CREATE TRIGGER IF NOT EXISTS view_repos_fts_au AFTER UPDATE OF repo, description ON view_repos BEGIN
  DELETE FROM search_fts WHERE rowid = old.rid;
  INSERT INTO search_fts (rowid, name, description) VALUES (new.rid, substr(new.repo, instr(new.repo, '/') + 1), new.description);
END;
CREATE TRIGGER IF NOT EXISTS view_repos_fts_ad AFTER DELETE ON view_repos BEGIN
  DELETE FROM search_fts WHERE rowid = old.rid;
END;
INSERT INTO search_fts (rowid, name, description) SELECT id, substr(repo, instr(repo, '/') + 1), NULL FROM repos WHERE deleted = 0;
INSERT INTO search_fts (rowid, name, description) SELECT rid, substr(repo, instr(repo, '/') + 1), NULL FROM view_repos;
-- Only a tenant with repositories from before this step has descriptions to fill.
INSERT INTO tenant_meta (k, v) SELECT 'facts_after', '0' WHERE EXISTS (SELECT 1 FROM repos) ON CONFLICT (k) DO NOTHING;
