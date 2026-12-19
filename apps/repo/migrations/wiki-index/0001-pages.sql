-- A wiki's pages by what they say (wiki/wiki-index-ops.ts; program#442): one row a page, as the
-- default branch has it, and its full-text index, which knows a word's forms ("deploying" finds
-- "deploy"). Derived from git: a search brings it up to the branch's tip before it reads it, so it's
-- never exported, and a wiki from before it needs no backfill. An aspect of its own: the wiki aspect
-- only adds to the repository's row, so a restore rebuilds it with that row.
CREATE TABLE IF NOT EXISTS wiki_pages (
  id INTEGER PRIMARY KEY,
  path TEXT NOT NULL UNIQUE,
  blob TEXT NOT NULL,
  title TEXT NOT NULL,
  -- The page's Markdown; empty for a page too long to index, found by its title alone.
  body TEXT NOT NULL
);
CREATE VIRTUAL TABLE IF NOT EXISTS wiki_pages_fts USING fts5(
  title,
  body,
  content = 'wiki_pages',
  content_rowid = 'id',
  tokenize = 'porter unicode61 remove_diacritics 2'
);
CREATE TRIGGER IF NOT EXISTS wiki_pages_ai AFTER INSERT ON wiki_pages BEGIN
  INSERT INTO wiki_pages_fts (rowid, title, body) VALUES (new.id, new.title, new.body);
END;
CREATE TRIGGER IF NOT EXISTS wiki_pages_ad AFTER DELETE ON wiki_pages BEGIN
  INSERT INTO wiki_pages_fts (wiki_pages_fts, rowid, title, body)
  VALUES ('delete', old.id, old.title, old.body);
END;
-- The commit the rows are whole at (one row), none before the first time they were.
CREATE TABLE IF NOT EXISTS wiki_indexed (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  tip TEXT NOT NULL,
  -- The wiki has more files than one read lists: the pages past it aren't here.
  truncated INTEGER NOT NULL
);
