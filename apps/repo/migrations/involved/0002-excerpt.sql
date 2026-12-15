-- A row keeps an excerpt of its body (1,024 characters) and whether it was cut; the full text
-- lives only in involved_fts, which search reads. updated_at is indexed for retention's prune.
ALTER TABLE involved ADD COLUMN cut INTEGER NOT NULL DEFAULT 0;
UPDATE involved SET cut = 1, body = substr(body, 1, 1024) WHERE length(body) > 1024;
CREATE INDEX involved_updated ON involved (updated_at, involved_id);
