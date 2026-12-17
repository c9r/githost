-- As the Tenant's status (its 0006): what a status was assuming goes into its words, once, as
-- sentences after its text; then the list and its index go.
UPDATE said SET text = text || CASE WHEN rtrim(text) GLOB '*[.!?]' THEN '' ELSE '.' END || ' Assuming: ' || (
  SELECT group_concat(
    CASE WHEN rtrim(j.value) GLOB '*[.!?]' THEN rtrim(j.value) ELSE rtrim(j.value) || '.' END, ' ')
  FROM json_each(said.assuming) j
) WHERE assuming <> '[]' AND removed_at IS NULL;
DROP INDEX said_assuming;
ALTER TABLE said DROP COLUMN assuming;
