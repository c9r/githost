-- The reviews aspect's search (issue and pull request search): an FTS5 index of each entry's title,
-- rowid = the reviews row's, written beside the row (reviews-sql.ts) so a search is one indexed
-- MATCH beside the list's own filters, never a scan at read time. The rowid is the implicit one,
-- which pruneClosed already relies on; nothing here VACUUMs.
CREATE VIRTUAL TABLE reviews_fts USING fts5(title, tokenize = 'unicode61 remove_diacritics 2');
INSERT INTO reviews_fts (rowid, title) SELECT rowid, title FROM reviews;
