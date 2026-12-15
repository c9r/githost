-- Each term's document frequency a column, for a search narrowed to one (`in:name`,
-- `in:description`): FTS5 counts a column-filtered phrase's hits in that column only, so search's
-- root needs the same count to score as one index would (src/rank.ts).
CREATE VIRTUAL TABLE repos_fts_c USING fts5vocab(repos_fts, 'col');
