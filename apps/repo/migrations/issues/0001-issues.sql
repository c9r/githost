-- The issues aspect, version 1 (collab-port, 2026-12-14). Ported from the gateway's collab schema
-- (issues/schema.ts and collab migrations 0002-0004), in Repo's own shape: principals are account
-- ids, never logins; a pull request's issue part is a row here with is_pull = 1.
--
-- One number sequence for issues, pull requests and issue files: issue_numbers. This aspect owns
-- it, and pulls and conversations take their numbers from IssuesSql.allocateNumber.
CREATE TABLE issue_numbers (
  number INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('issue', 'pull', 'file')),
  -- An issue file's path while it holds the number (conversations), else NULL.
  path TEXT UNIQUE,
  at INTEGER NOT NULL
);

CREATE TABLE issues (
  number INTEGER PRIMARY KEY REFERENCES issue_numbers (number),
  is_pull INTEGER NOT NULL DEFAULT 0,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  author_id INTEGER NOT NULL,
  author_owner_id INTEGER,
  author_relation TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'closed')),
  state_reason TEXT,
  locked INTEGER NOT NULL DEFAULT 0,
  lock_reason TEXT,
  milestone INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  closed_at INTEGER,
  closed_by_id INTEGER,
  closed_by_owner_id INTEGER,
  -- A pull request's merge time, kept on its issue part so issue reads carry it.
  merged_at INTEGER,
  -- Bumped by every write to the issue, its labels, assignees or comments: the ETag's source.
  version INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX issues_state ON issues (state, number);
CREATE INDEX issues_updated ON issues (updated_at);
CREATE INDEX issues_author ON issues (author_id, number);
CREATE INDEX issues_milestone ON issues (milestone) WHERE milestone IS NOT NULL;

-- Labels. A deleted label is a tombstone: issue_labels keep it, reads skip it, a restore clears
-- deleted_at, and the aspect's alarm purges it after the restore window.
CREATE TABLE labels (
  label_id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL COLLATE NOCASE,
  color TEXT NOT NULL DEFAULT 'ededed',
  description TEXT,
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE UNIQUE INDEX labels_live_name ON labels (name) WHERE deleted_at IS NULL;
CREATE INDEX labels_deleted ON labels (deleted_at) WHERE deleted_at IS NOT NULL;

CREATE TABLE issue_labels (
  number INTEGER NOT NULL,
  label_id INTEGER NOT NULL,
  PRIMARY KEY (number, label_id)
) WITHOUT ROWID;
CREATE INDEX issue_labels_label ON issue_labels (label_id, number);

-- Milestones. Deleted ones are tombstones too: issues keep the number, reads skip it.
CREATE TABLE milestones (
  number INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  description TEXT,
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'closed')),
  due_on INTEGER,
  creator_id INTEGER NOT NULL,
  creator_owner_id INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  closed_at INTEGER,
  deleted_at INTEGER
);
CREATE UNIQUE INDEX milestones_live_title ON milestones (title) WHERE deleted_at IS NULL;
CREATE INDEX milestones_deleted ON milestones (deleted_at) WHERE deleted_at IS NOT NULL;

CREATE TABLE issue_assignees (
  number INTEGER NOT NULL,
  account_id INTEGER NOT NULL,
  -- The act that assigned them (acts): a hook starts only an agent a writer assigned.
  act INTEGER NOT NULL,
  PRIMARY KEY (number, account_id)
) WITHOUT ROWID;
CREATE INDEX issue_assignees_account ON issue_assignees (account_id, number);

-- Everyone an issue ever mentioned, for the `mentioned` filter and involvement.
CREATE TABLE issue_mentions (
  number INTEGER NOT NULL,
  account_id INTEGER NOT NULL,
  PRIMARY KEY (number, account_id)
) WITHOUT ROWID;
CREATE INDEX issue_mentions_account ON issue_mentions (account_id, number);

-- Comments on an issue or a pull request's conversation. A pull request's diff comments are the
-- pulls aspect's (their own id space, as on GitHub). A deleted comment is a tombstone.
CREATE TABLE issue_comments (
  comment_id INTEGER PRIMARY KEY AUTOINCREMENT,
  number INTEGER NOT NULL,
  author_id INTEGER NOT NULL,
  author_owner_id INTEGER,
  author_relation TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER,
  deleted_at INTEGER,
  deleted_by INTEGER,
  version INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX issue_comments_number ON issue_comments (number, comment_id);
CREATE INDEX issue_comments_deleted ON issue_comments (deleted_at) WHERE deleted_at IS NOT NULL;

-- Reactions on an issue, an issue comment, or (the pulls aspect's) a review comment.
CREATE TABLE reactions (
  subject_kind TEXT NOT NULL CHECK (subject_kind IN ('issue', 'issue-comment', 'review-comment')),
  subject_id INTEGER NOT NULL,
  account_id INTEGER NOT NULL,
  content TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (subject_kind, subject_id, account_id, content)
) WITHOUT ROWID;

-- The timeline: what happened to an issue or pull request, in order.
CREATE TABLE issue_events (
  event_id INTEGER PRIMARY KEY AUTOINCREMENT,
  number INTEGER NOT NULL,
  event TEXT NOT NULL,
  actor_id INTEGER,
  actor_owner_id INTEGER,
  at INTEGER NOT NULL,
  data TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX issue_events_number ON issue_events (number, event_id);

-- Prior versions, restorable for RESTORE_WINDOW_DAYS (@githost/lib/versions). thing_id is one
-- field family: issue/<n>/title, issue/<n>/labels, comment/<id>, label/<id>, milestone/<n>, …
CREATE TABLE issues_versions (
  thing_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  prior TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  actor INTEGER,
  reason TEXT NOT NULL,
  at INTEGER NOT NULL,
  kept_until INTEGER NOT NULL,
  PRIMARY KEY (thing_id, version)
) WITHOUT ROWID;
CREATE INDEX issues_versions_kept ON issues_versions (kept_until);
