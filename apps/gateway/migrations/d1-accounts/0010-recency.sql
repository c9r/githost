-- DB_ACCOUNTS v10: a site administrator's repository search walks the directory by an index
-- (issue admin-repo-search-scans-directory). repo_recency holds each public repository's
-- recency, coalesce(pushed_at, created_at) across repo_facts and repos, which no one index on
-- either table can hold; triggers keep it as the mirror writes, whichever table's row lands first
-- (0 until the other does). Triggers are one line each (src/d1migrate.ts).
CREATE TABLE IF NOT EXISTS repo_recency (id INTEGER PRIMARY KEY, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS repo_recency_at ON repo_recency(at, id);
CREATE TRIGGER IF NOT EXISTS repo_recency_ai AFTER INSERT ON repo_facts BEGIN INSERT OR REPLACE INTO repo_recency (id, at) VALUES (new.id, coalesce(new.pushed_at, (SELECT created_at FROM repos WHERE id = new.id), 0)); END;
CREATE TRIGGER IF NOT EXISTS repo_recency_au AFTER UPDATE OF pushed_at ON repo_facts BEGIN INSERT OR REPLACE INTO repo_recency (id, at) VALUES (new.id, coalesce(new.pushed_at, (SELECT created_at FROM repos WHERE id = new.id), 0)); END;
CREATE TRIGGER IF NOT EXISTS repo_recency_ad AFTER DELETE ON repo_facts BEGIN DELETE FROM repo_recency WHERE id = old.id; END;
CREATE TRIGGER IF NOT EXISTS repo_recency_repo AFTER INSERT ON repos BEGIN UPDATE repo_recency SET at = coalesce((SELECT pushed_at FROM repo_facts WHERE id = new.id), new.created_at) WHERE id = new.id; END;
INSERT OR REPLACE INTO repo_recency (id, at) SELECT f.id, coalesce(f.pushed_at, r.created_at, 0) FROM repo_facts f LEFT JOIN repos r ON r.id = f.id;
