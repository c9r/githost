-- The other repositories a status's words name, by id as they were when it was said (said-names-ops.ts):
-- a JSON list, '[]' for none. '' is a status never shown here: a name led nowhere, or there were too
-- many to check. NULL is one kept before this, whose words are read instead.
ALTER TABLE said ADD COLUMN names TEXT;
