-- Search ranking's store side (program notebooks/search-ranking.md, "Reads"). Each store reports
-- its own corpus statistics, and search's root sums them over every store to score with global
-- BM25. That needs three things here:
--
-- 1. The index holds public repositories only, so its document frequencies and the stats are
--    public ones, and a private repository's name never shapes a score. It reads its content
--    through a view, so 'rebuild' and 'integrity-check' still agree with it.
-- 2. The tokenizer is pinned, `unicode61 remove_diacritics 2`: the root tokenizes candidates in
--    TypeScript (src/tokens.ts), which test/tokens.test.ts holds to this tokenizer.
-- 3. Per-column token totals (fts_stats), kept by triggers from each row's token counts, which the
--    writer computes with that same tokenizer; and document frequencies from fts5vocab.

ALTER TABLE repo_facts ADD COLUMN name_tokens INTEGER NOT NULL DEFAULT 0;
ALTER TABLE repo_facts ADD COLUMN description_tokens INTEGER NOT NULL DEFAULT 0;

DROP TRIGGER repo_facts_ai;
DROP TRIGGER repo_facts_ad;
DROP TRIGGER repo_facts_au;
DROP TABLE repos_fts;

CREATE VIEW public_repos AS SELECT id, name, description FROM repo_facts WHERE public = 1;
CREATE VIRTUAL TABLE repos_fts USING fts5(name, description, content='public_repos', content_rowid='id', tokenize='unicode61 remove_diacritics 2');
CREATE TRIGGER repo_facts_ai AFTER INSERT ON repo_facts WHEN new.public = 1 BEGIN INSERT INTO repos_fts (rowid, name, description) VALUES (new.id, new.name, new.description); END;
CREATE TRIGGER repo_facts_ad AFTER DELETE ON repo_facts WHEN old.public = 1 BEGIN INSERT INTO repos_fts (repos_fts, rowid, name, description) VALUES ('delete', old.id, old.name, old.description); END;
CREATE TRIGGER repo_facts_au AFTER UPDATE OF name, description, public ON repo_facts WHEN old.public = 1 OR new.public = 1 BEGIN INSERT INTO repos_fts (repos_fts, rowid, name, description) SELECT 'delete', old.id, old.name, old.description WHERE old.public = 1; INSERT INTO repos_fts (rowid, name, description) SELECT new.id, new.name, new.description WHERE new.public = 1; END;
INSERT INTO repos_fts (repos_fts) VALUES ('rebuild');

-- The rows already here get their token counts from the index itself, once: FTS5's own count of
-- each row's tokens a column, grouped in one pass.
CREATE VIRTUAL TABLE repos_fts_i USING fts5vocab(repos_fts, 'instance');
CREATE TABLE repo_tokens AS SELECT doc AS id, sum(col = 'name') AS name_tokens, sum(col = 'description') AS description_tokens FROM repos_fts_i GROUP BY doc;
UPDATE repo_facts SET name_tokens = t.name_tokens, description_tokens = t.description_tokens FROM repo_tokens t WHERE repo_facts.id = t.id;
DROP TABLE repo_tokens;
DROP TABLE repos_fts_i;

-- Each term's document frequency over public repositories: one indexed lookup a term.
CREATE VIRTUAL TABLE repos_fts_v USING fts5vocab(repos_fts, 'row');

-- The store's public corpus, one row: how many documents, and how many tokens each column holds.
CREATE TABLE fts_stats (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  docs INTEGER NOT NULL,
  name_tokens INTEGER NOT NULL,
  description_tokens INTEGER NOT NULL
);
INSERT INTO fts_stats (id, docs, name_tokens, description_tokens)
  SELECT 1, count(*), coalesce(sum(name_tokens), 0), coalesce(sum(description_tokens), 0) FROM repo_facts WHERE public = 1;
CREATE TRIGGER fts_stats_ai AFTER INSERT ON repo_facts WHEN new.public = 1 BEGIN UPDATE fts_stats SET docs = docs + 1, name_tokens = name_tokens + new.name_tokens, description_tokens = description_tokens + new.description_tokens WHERE id = 1; END;
CREATE TRIGGER fts_stats_ad AFTER DELETE ON repo_facts WHEN old.public = 1 BEGIN UPDATE fts_stats SET docs = docs - 1, name_tokens = name_tokens - old.name_tokens, description_tokens = description_tokens - old.description_tokens WHERE id = 1; END;
CREATE TRIGGER fts_stats_au AFTER UPDATE OF public, name_tokens, description_tokens ON repo_facts WHEN old.public = 1 OR new.public = 1 BEGIN UPDATE fts_stats SET docs = docs - old.public + new.public, name_tokens = name_tokens - old.public * old.name_tokens + new.public * new.name_tokens, description_tokens = description_tokens - old.public * old.description_tokens + new.public * new.description_tokens WHERE id = 1; END;
