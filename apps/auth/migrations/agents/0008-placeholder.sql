-- A placeholder agent (POST /agents/placeholders): an identity from before githost, held under its
-- name already retired. A placeholder of the same name is made once and answered again; a real
-- agent's name (live or retired) is never one.
ALTER TABLE OwnedAgent ADD COLUMN placeholder INTEGER NOT NULL DEFAULT 0 CHECK (placeholder IN (0, 1));
