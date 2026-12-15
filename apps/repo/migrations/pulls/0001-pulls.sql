-- The pulls aspect, version 1 (collab-port, 2026-12-14). Ported from the gateway's reviews,
-- revisions, verdicts, comments (with a path), pull_reviewers, pending_reviews, pending_comments
-- and outgoing_pulls, in Repo's own shape: principals are account ids. A pull request's title,
-- body, labels, state and conversation are its issue part (the issues aspect, same number).

-- Id sequences shared by a table and its pending (draft) twin, so a pending review and its
-- comments keep their ids when submitted, as on GitHub, while drafts stay in tables nothing else
-- reads (the gateway's reason for keeping them apart).
CREATE TABLE pull_sequences (
  name TEXT PRIMARY KEY CHECK (name IN ('review', 'review-comment')),
  last INTEGER NOT NULL
) WITHOUT ROWID;
INSERT INTO pull_sequences (name, last) VALUES ('review', 0), ('review-comment', 0);

CREATE TABLE pulls (
  number INTEGER PRIMARY KEY,
  head_ref TEXT NOT NULL,
  head_oid TEXT NOT NULL,
  -- This repository, or the fork the head is in.
  head_repo_id INTEGER NOT NULL,
  -- When the fork holding the head was deleted; the head stays at refs/pull/<n>/head.
  head_gone_at INTEGER,
  base_ref TEXT NOT NULL,
  base_oid TEXT NOT NULL,
  draft INTEGER NOT NULL DEFAULT 0,
  maintainer_can_modify INTEGER NOT NULL DEFAULT 0,
  -- 1 at opening, one more each time the head moves (pull_revisions).
  revision INTEGER NOT NULL DEFAULT 1,
  -- The act that opened it (acts).
  act INTEGER NOT NULL,
  -- The decisive verdict at the current revision: none, approved, changes_requested.
  decision TEXT NOT NULL DEFAULT 'none' CHECK (decision IN ('none', 'approved', 'changes_requested')),
  merged_at INTEGER,
  merged_by_id INTEGER,
  merged_by_owner_id INTEGER,
  merged_oid TEXT,
  merge_method TEXT,
  -- Mergeability and the diff's size, as the engine last computed them for head_oid
  -- (facts_head): stale facts read as unknown.
  facts_head TEXT,
  mergeable TEXT NOT NULL DEFAULT 'unknown' CHECK (mergeable IN ('clean', 'conflicting', 'unknown')),
  rebaseable INTEGER,
  commits INTEGER NOT NULL DEFAULT 0,
  additions INTEGER NOT NULL DEFAULT 0,
  deletions INTEGER NOT NULL DEFAULT 0,
  changed_files INTEGER NOT NULL DEFAULT 0,
  -- Whose move it is, as JSON {kind, accounts}: the one place it's decided (PullsOps.refreshWaiting).
  waiting_on TEXT NOT NULL DEFAULT '{"kind":"reviewers","accounts":[]}',
  version INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX pulls_head ON pulls (head_repo_id, head_ref);
CREATE INDEX pulls_head_oid ON pulls (head_oid);
CREATE INDEX pulls_base ON pulls (base_ref);
CREATE INDEX pulls_merged_oid ON pulls (merged_oid) WHERE merged_oid IS NOT NULL;

-- Every head a pull request has had.
CREATE TABLE pull_revisions (
  number INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  head_oid TEXT NOT NULL,
  base_oid TEXT NOT NULL,
  by_id INTEGER,
  by_owner_id INTEGER,
  -- The act that brought it (acts).
  act INTEGER NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (number, revision)
) WITHOUT ROWID;
CREATE INDEX pull_revisions_head ON pull_revisions (head_oid);

-- Requested reviewers: an account or a team, exactly one.
CREATE TABLE pull_reviewers (
  number INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('account', 'team')),
  reviewer_id INTEGER NOT NULL,
  requested_by INTEGER,
  -- The act that asked (acts): a hook starts only an agent a writer asked.
  act INTEGER NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (number, kind, reviewer_id)
) WITHOUT ROWID;
CREATE INDEX pull_reviewers_reviewer ON pull_reviewers (kind, reviewer_id, number);

-- Submitted reviews. A pending one is in pending_reviews until submitted.
CREATE TABLE reviews (
  review_id INTEGER PRIMARY KEY,
  number INTEGER NOT NULL,
  author_id INTEGER NOT NULL,
  author_owner_id INTEGER,
  author_relation TEXT NOT NULL,
  -- The act that gave it (acts): whose side it counts for, and what its giver could approve.
  act INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('COMMENTED', 'APPROVED', 'CHANGES_REQUESTED', 'DISMISSED')),
  body TEXT NOT NULL DEFAULT '',
  revision INTEGER NOT NULL,
  commit_oid TEXT NOT NULL,
  -- The reviewer's teams (ids) when they reviewed: code owners.
  teams TEXT NOT NULL DEFAULT '[]',
  submitted_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX reviews_number ON reviews (number, review_id);

-- Comments on lines of the diff. A thread is a root comment (in_reply_to NULL) and its replies.
-- A deleted comment is a tombstone, purged after the restore window.
CREATE TABLE review_comments (
  comment_id INTEGER PRIMARY KEY,
  number INTEGER NOT NULL,
  review_id INTEGER,
  author_id INTEGER NOT NULL,
  author_owner_id INTEGER,
  author_relation TEXT NOT NULL,
  body TEXT NOT NULL,
  path TEXT NOT NULL,
  -- NULL once a later push outdates the line.
  line INTEGER,
  side TEXT NOT NULL CHECK (side IN ('LEFT', 'RIGHT')),
  start_line INTEGER,
  start_side TEXT CHECK (start_side IN ('LEFT', 'RIGHT')),
  commit_oid TEXT NOT NULL,
  original_commit_oid TEXT NOT NULL,
  original_line INTEGER NOT NULL,
  original_start_line INTEGER,
  diff_hunk TEXT NOT NULL DEFAULT '',
  in_reply_to INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER,
  deleted_at INTEGER,
  deleted_by INTEGER,
  version INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX review_comments_number ON review_comments (number, comment_id);
CREATE INDEX review_comments_thread ON review_comments (in_reply_to) WHERE in_reply_to IS NOT NULL;
CREATE INDEX review_comments_deleted ON review_comments (deleted_at) WHERE deleted_at IS NOT NULL;

-- A thread's resolution, keyed by its root comment.
CREATE TABLE review_threads (
  root_id INTEGER PRIMARY KEY,
  number INTEGER NOT NULL,
  resolved_at INTEGER,
  resolved_by_id INTEGER,
  resolved_by_owner_id INTEGER
);
CREATE INDEX review_threads_number ON review_threads (number, root_id);

-- GitHub's draft review: one per person per pull request, seen only by its author until submitted.
CREATE TABLE pending_reviews (
  review_id INTEGER PRIMARY KEY,
  number INTEGER NOT NULL,
  author_id INTEGER NOT NULL,
  author_owner_id INTEGER,
  body TEXT NOT NULL DEFAULT '',
  commit_oid TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX pending_reviews_author ON pending_reviews (number, author_id);

CREATE TABLE pending_comments (
  comment_id INTEGER PRIMARY KEY,
  review_id INTEGER NOT NULL,
  body TEXT NOT NULL,
  path TEXT NOT NULL,
  line INTEGER NOT NULL,
  side TEXT NOT NULL CHECK (side IN ('LEFT', 'RIGHT')),
  start_line INTEGER,
  start_side TEXT CHECK (start_side IN ('LEFT', 'RIGHT')),
  commit_oid TEXT NOT NULL,
  in_reply_to INTEGER,
  diff_hunk TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX pending_comments_review ON pending_comments (review_id, comment_id);

-- Provenance: the agent sessions that produced a pull request's commits.
CREATE TABLE pull_sessions (
  number INTEGER NOT NULL,
  session_id TEXT NOT NULL,
  agent_id INTEGER NOT NULL,
  attached_at INTEGER NOT NULL,
  PRIMARY KEY (number, session_id)
) WITHOUT ROWID;

-- In a fork: its branches' pull requests into other repositories of the network, so a push to the
-- branch tells each base its new head.
CREATE TABLE pull_outgoing (
  ref TEXT NOT NULL,
  base_repo_id INTEGER NOT NULL,
  number INTEGER NOT NULL,
  PRIMARY KEY (base_repo_id, number)
) WITHOUT ROWID;
CREATE INDEX pull_outgoing_ref ON pull_outgoing (ref);

CREATE TABLE pulls_versions (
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
CREATE INDEX pulls_versions_kept ON pulls_versions (kept_until);
