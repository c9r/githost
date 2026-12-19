-- The Tenant's repositories' wiki pages, for searches across wikis (program#442): a row a page, as
-- its repository's stream sends it (wiki/page, wiki/page-removed), and its words in wiki_text_fts.
-- Words match as typed, as in the fact stores: no word forms, which one wiki's own index has.
CREATE TABLE wiki_text (
  id INTEGER PRIMARY KEY,
  repo_id INTEGER NOT NULL,
  path TEXT NOT NULL,
  title TEXT NOT NULL,
  -- The commit that last changed the page, where that's known exactly; else null.
  updated_at INTEGER,
  updated_by INTEGER,
  UNIQUE (repo_id, path)
);
-- The title and up to 16,000 characters of text, rowid = wiki_text.id.
CREATE VIRTUAL TABLE wiki_text_fts USING fts5(title, text, tokenize = 'unicode61 remove_diacritics 2');
INSERT INTO wiki_text_fts (wiki_text_fts, rank) VALUES ('pgsz', 64000);
