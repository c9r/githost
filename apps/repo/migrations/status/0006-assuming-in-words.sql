-- A status is the agent's own words, one piece of prose: what it was assuming goes into them. Each
-- belief kept as a list becomes a sentence after the status's text, once, unlabeled (each was written
-- as a sentence about what's unchecked), so what an agent said stays said; then the list and its index go.
UPDATE status SET text = text || CASE WHEN rtrim(text) GLOB '*[.!?]' THEN '' ELSE '.' END || ' ' || (
  SELECT group_concat(
    CASE WHEN rtrim(j.value) GLOB '*[.!?]' THEN rtrim(j.value) ELSE rtrim(j.value) || '.' END, ' ')
  FROM json_each(status.assuming) j
) WHERE assuming <> '[]' AND removed_at IS NULL;
DROP INDEX status_assuming;
ALTER TABLE status DROP COLUMN assuming;
