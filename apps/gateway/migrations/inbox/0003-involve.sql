-- Inbox aspect "inbox" v3: involvement (projects/platform/notebooks/search.md, S3). One row per
-- issue or pull request that involves this principal or an agent it owns, as of its newest
-- snapshot (search/involve.ts keepInvolved), by repository handle and number. involved_fts keeps
-- its own content (titles), rowid = involved.id.
CREATE TABLE IF NOT EXISTS involved (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_name TEXT NOT NULL,
  repo_id INTEGER NOT NULL,
  repo TEXT NOT NULL,
  number INTEGER NOT NULL,
  pull INTEGER NOT NULL,
  title TEXT NOT NULL,
  author TEXT NOT NULL COLLATE NOCASE,
  state TEXT NOT NULL,
  state_reason TEXT,
  merged INTEGER NOT NULL DEFAULT 0,
  draft INTEGER NOT NULL DEFAULT 0,
  labels TEXT NOT NULL,
  assignees TEXT NOT NULL,
  reviewers TEXT NOT NULL,
  commenters TEXT NOT NULL,
  mentions TEXT NOT NULL,
  comments INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  closed_at INTEGER,
  merged_at INTEGER,
  UNIQUE (repo_name, number)
);
CREATE INDEX IF NOT EXISTS involved_updated ON involved(updated_at);
CREATE VIRTUAL TABLE IF NOT EXISTS involved_fts USING fts5(title);
