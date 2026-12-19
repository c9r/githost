-- What the wiki still has to hand its repository for searches across wikis (program#442): a row a
-- page whose file changed or went since the repository last took it, kept by triggers in the
-- transaction that changes the index. `blob` is the page's as marked, null for one that's gone, so a
-- page marked again while it's being sent stays marked (wiki-index-ops.ts share).
CREATE TABLE wiki_share_out (
  path TEXT PRIMARY KEY,
  blob TEXT
);
CREATE TRIGGER wiki_pages_share_ai AFTER INSERT ON wiki_pages BEGIN
  INSERT INTO wiki_share_out (path, blob) VALUES (new.path, new.blob)
  ON CONFLICT (path) DO UPDATE SET blob = excluded.blob;
END;
CREATE TRIGGER wiki_pages_share_ad AFTER DELETE ON wiki_pages BEGIN
  INSERT INTO wiki_share_out (path, blob) VALUES (old.path, NULL)
  ON CONFLICT (path) DO UPDATE SET blob = NULL;
END;
-- The pages indexed already: their repository hasn't had any of them.
INSERT INTO wiki_share_out (path, blob) SELECT path, blob FROM wiki_pages;
