-- Issue types (idb-fields, 2026-12-16), GitHub's: an organization's kinds of issue, which each of
-- its repositories' issues may carry one of (the Repo keeps the id, issues migration 15). Every
-- Tenant starts with GitHub's three; only an organization's are ever served (a person has none, as
-- on GitHub). A deleted one is gone: an issue that carried it carries none.
CREATE TABLE issue_types (
  type_id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL COLLATE NOCASE,
  description TEXT,
  -- GitHub's colors: gray, blue, green, yellow, orange, red, pink, purple; null for none.
  color TEXT,
  is_enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX issue_types_name ON issue_types (name);
INSERT INTO issue_types (name, description, color, created_at, updated_at) VALUES
  ('Task', 'A specific piece of work', 'yellow', CAST(unixepoch('subsec') * 1000 AS INTEGER), CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('Bug', 'An unexpected problem or behavior', 'red', CAST(unixepoch('subsec') * 1000 AS INTEGER), CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ('Feature', 'A request, idea, or new functionality', 'blue', CAST(unixepoch('subsec') * 1000 AS INTEGER), CAST(unixepoch('subsec') * 1000 AS INTEGER));
