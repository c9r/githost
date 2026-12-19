-- The FTS index's pages at 64000 bytes (architect's rule 1): a write rewrites few, large pages
-- instead of many small ones, so each change costs fewer rows. Changes only how pages are written.
INSERT INTO involved_fts (involved_fts, rank) VALUES ('pgsz', 64000);
