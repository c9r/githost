-- An issue file is an issue like any other: its row here is derived from the file, written only by
-- the record pass that reads a push changing it (record/issue-rows.ts), never on its own.
-- path: the file while it holds the number; file_oid: its blob as of that pass, which an edit is
-- made against; file: what the file says that no issue column holds (branch, who pushed it and the
-- name its commit gives, the names it assigns, its column, whether its body was cut), as JSON.
ALTER TABLE issues ADD COLUMN path TEXT;
ALTER TABLE issues ADD COLUMN file_oid TEXT;
ALTER TABLE issues ADD COLUMN file TEXT;
CREATE UNIQUE INDEX issues_path ON issues (path) WHERE path IS NOT NULL;
