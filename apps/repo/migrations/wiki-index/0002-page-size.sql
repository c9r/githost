-- The index's pages at 64,000 bytes, not FTS5's default 4,050 (program#442; row-meter's probe of
-- FTS5's rows): a wiki page is long text, up to 256 KiB, and FTS5 writes a row for each page of a
-- segment, so a page indexed at the default size wrote tens of rows where this writes about ten. Only
-- what's written from now on takes it: the segments there are merged in as FTS5 goes. 64000 is a
-- literal on purpose: FTS5 refuses a REAL, which a bound number from JavaScript arrives as.
INSERT INTO wiki_pages_fts (wiki_pages_fts, rank) VALUES ('pgsz', 64000);
