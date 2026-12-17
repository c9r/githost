-- A placeholder agent: an identity from before githost (an import's author), made already retired
-- (auth's POST /agents/placeholders). A display copy, so a byline reads "imported" and the import
-- finds an organization's placeholders by name in one read; never authority.
ALTER TABLE agents ADD COLUMN placeholder INTEGER NOT NULL DEFAULT 0 CHECK (placeholder IN (0, 1));
