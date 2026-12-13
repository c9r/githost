-- The issue index's inferred schema (src/repo/record.ts, docs/api/record.md "Schema"): per project
-- (each project has one issue folder), every front-matter key its issues use, how many use it, and
-- as what (string, number, date, list), and the values in use with their counts. Kept up to date
-- by each push's diff and recomputed by a rebuild. Not validation: a new key or value widens it.
-- Derived: not exported; the next rebuild recomputes it.
CREATE TABLE record_schema_keys (
  project TEXT NOT NULL,
  key TEXT NOT NULL,
  type TEXT NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (project, key, type)
);
-- At most VALUES_KEPT distinct values per key (record.ts); values longer than VALUE_CHARS aren't counted.
CREATE TABLE record_schema_values (
  project TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (project, key, value)
);
-- Rows from before have no schema: the next record pass rebuilds the index, which computes it.
DELETE FROM meta WHERE k = 'issues_sig';
