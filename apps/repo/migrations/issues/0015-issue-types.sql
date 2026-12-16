-- Issue types (idb-fields, 2026-12-16), GitHub's: the organization's (its Tenant's issue-types
-- aspect) that an issue carries, by id; null for none. A pull request carries none.
ALTER TABLE issues ADD COLUMN type_id INTEGER;
CREATE INDEX issues_type ON issues (type_id) WHERE type_id IS NOT NULL;
-- The owner's issue types as this repository last read them (issues-types.ts), to name an issue's
-- type without asking the Tenant on every read: read again when it's older than
-- Issues.TYPES_HELD_MS and an issue here carries one, and whenever one is set. A type gone from it
-- names nothing, so an issue that carried a deleted type reads as carrying none.
CREATE TABLE issue_types_held (
  type_id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  color TEXT,
  is_enabled INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE issue_types_read (
  only INTEGER PRIMARY KEY CHECK (only = 1),
  at INTEGER NOT NULL
);
