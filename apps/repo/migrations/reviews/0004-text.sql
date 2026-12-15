-- Search finds words in an issue's or pull request's body and comments too: the index gains
-- `text`, which each review/upsert carries (at most 16,000 characters). FTS5 can't add a column,
-- so the index is made again; entries written before it hold their titles until their next
-- update sends the text.
DROP TABLE reviews_fts;
CREATE VIRTUAL TABLE reviews_fts USING fts5(title, text, tokenize = 'unicode61 remove_diacritics 2');
INSERT INTO reviews_fts (rowid, title, text) SELECT rowid, title, '' FROM reviews;
