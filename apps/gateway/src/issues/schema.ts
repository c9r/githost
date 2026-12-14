// Issues and pull requests in the Repo DO (collab stream). GitHub's model: a pull request is an
// issue with a pull part, and both share one number sequence.
//
//   issues          number, title, body, state, author… for every issue and pull request
//   reviews         the pull part (kept from refs/for reviews; reviews.id = issues.number)
//   revisions       each head a pull request has had
//   comments        issue comments (path NULL) and review comments (path set), one id space
//   verdicts        pull request reviews: APPROVED / CHANGES_REQUESTED / COMMENTED / DISMISSED
//   labels, issue_labels, milestones, issue_assignees, reactions, issue_events (the timeline),
//   pull_reviewers (requested reviewers)
//
// Every statement is idempotent: CREATE … IF NOT EXISTS, ADD COLUMN that tolerates "duplicate
// column", and a one-time copy of existing reviews into `issues` guarded by meta.collab_schema.
import type { DurableObjectStorage } from "@cloudflare/workers-types";

export const COLLAB_SCHEMA = 1;

const TABLES = `
  CREATE TABLE IF NOT EXISTS issues (
    number INTEGER PRIMARY KEY,
    pull INTEGER NOT NULL DEFAULT 0,
    title TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    author TEXT NOT NULL,
    author_kind TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'open',
    state_reason TEXT,
    locked INTEGER NOT NULL DEFAULT 0,
    milestone INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    closed_at INTEGER,
    closed_by TEXT,
    closed_by_kind TEXT
  );
  CREATE INDEX IF NOT EXISTS issues_state ON issues(state, number);
  CREATE INDEX IF NOT EXISTS issues_updated ON issues(updated_at);
  CREATE INDEX IF NOT EXISTS issues_author ON issues(author);
  CREATE INDEX IF NOT EXISTS issues_milestone ON issues(milestone);
  CREATE TABLE IF NOT EXISTS labels (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    color TEXT NOT NULL DEFAULT 'ededed',
    description TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS issue_labels (
    issue INTEGER NOT NULL,
    label INTEGER NOT NULL,
    PRIMARY KEY (issue, label)
  );
  CREATE INDEX IF NOT EXISTS issue_labels_label ON issue_labels(label, issue);
  CREATE TABLE IF NOT EXISTS milestones (
    number INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL UNIQUE,
    description TEXT,
    state TEXT NOT NULL DEFAULT 'open',
    due_on INTEGER,
    creator TEXT NOT NULL,
    creator_kind TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    closed_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS issue_assignees (
    issue INTEGER NOT NULL,
    login TEXT NOT NULL,
    kind TEXT NOT NULL,
    PRIMARY KEY (issue, login)
  );
  CREATE INDEX IF NOT EXISTS issue_assignees_login ON issue_assignees(login, issue);
  CREATE TABLE IF NOT EXISTS reactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    subject TEXT NOT NULL,
    subject_id INTEGER NOT NULL,
    user TEXT NOT NULL,
    user_kind TEXT NOT NULL,
    content TEXT NOT NULL,
    at INTEGER NOT NULL,
    UNIQUE (subject, subject_id, user, content)
  );
  CREATE TABLE IF NOT EXISTS issue_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    issue INTEGER NOT NULL,
    event TEXT NOT NULL,
    actor TEXT NOT NULL,
    actor_kind TEXT NOT NULL,
    at INTEGER NOT NULL,
    data TEXT NOT NULL DEFAULT '{}'
  );
  CREATE INDEX IF NOT EXISTS issue_events_issue ON issue_events(issue, id);
  CREATE TABLE IF NOT EXISTS pull_reviewers (
    pull INTEGER NOT NULL,
    login TEXT NOT NULL,
    kind TEXT NOT NULL,
    PRIMARY KEY (pull, login)
  );
  -- In a fork: its branches' pull requests into other repositories of the network, so a push
  -- to the branch re-syncs them (pulls/forks.ts).
  CREATE TABLE IF NOT EXISTS outgoing_pulls (
    ref TEXT NOT NULL,
    base TEXT NOT NULL,
    number INTEGER NOT NULL,
    PRIMARY KEY (base, number)
  );
  CREATE INDEX IF NOT EXISTS outgoing_pulls_ref ON outgoing_pulls(ref);
`;

const COLUMNS = [
  // The pull part.
  "ALTER TABLE reviews ADD COLUMN head_ref TEXT",
  "ALTER TABLE reviews ADD COLUMN draft INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE reviews ADD COLUMN merge_method TEXT",
  // Who the pull request waits on, as JSON {kind, logins}; kept current by refreshWaiting.
  "ALTER TABLE reviews ADD COLUMN waiting_on TEXT",
  // The head's checks as JSON (pulls/checks.ts HeadChecks); kept current with waiting_on.
  "ALTER TABLE reviews ADD COLUMN checks TEXT",
  // A pull request from a fork: the fork (owner/name) and its storage key; head_ref is its branch.
  "ALTER TABLE reviews ADD COLUMN head_repo TEXT",
  "ALTER TABLE reviews ADD COLUMN head_key TEXT",
  // When the fork was deleted (its head stays here, at refs/pull/<n>/head; head.repo is null).
  "ALTER TABLE reviews ADD COLUMN head_gone INTEGER",
  // GitHub's author_association when the pull request opened (auth/can.ts association): display
  // and payloads only, never a trust decision. NULL (opened before): COLLABORATOR.
  "ALTER TABLE reviews ADD COLUMN author_association TEXT",
  // In a fork: the base's storage key (r<id>), so a base deleted and made again under its name
  // is never taken for the one the pull request is in.
  "ALTER TABLE outgoing_pulls ADD COLUMN base_key TEXT NOT NULL DEFAULT ''",
  // Auto-merge (pulls/automerge.ts): who enabled it and how, as JSON; and the (head, tip) it was
  // last queued for, so one state is queued once.
  "ALTER TABLE reviews ADD COLUMN auto_merge TEXT",
  "ALTER TABLE reviews ADD COLUMN auto_merge_due TEXT",
  // Review comments (comments with a path).
  "ALTER TABLE comments ADD COLUMN side TEXT",
  "ALTER TABLE comments ADD COLUMN start_line INTEGER",
  "ALTER TABLE comments ADD COLUMN start_side TEXT",
  "ALTER TABLE comments ADD COLUMN commit_id TEXT",
  "ALTER TABLE comments ADD COLUMN original_commit_id TEXT",
  "ALTER TABLE comments ADD COLUMN original_line INTEGER",
  "ALTER TABLE comments ADD COLUMN original_start_line INTEGER",
  "ALTER TABLE comments ADD COLUMN in_reply_to INTEGER",
  "ALTER TABLE comments ADD COLUMN pull_review INTEGER",
  "ALTER TABLE comments ADD COLUMN updated_at INTEGER",
  // GitHub's diff_hunk, computed by the engine when the comment is made (collab-engine).
  "ALTER TABLE comments ADD COLUMN diff_hunk TEXT",
  // The comment's author by account id, and a Bot author's owner login, kept at write from the
  // actor (0 calls): shapes show `agent_owner` on Bot users. NULL on older rows: shown without.
  "ALTER TABLE comments ADD COLUMN author_id INTEGER",
  "ALTER TABLE comments ADD COLUMN author_owner TEXT",
  // A review thread's state, on its root comment (pulls/threads.ts).
  "ALTER TABLE comments ADD COLUMN resolved_at INTEGER",
  "ALTER TABLE comments ADD COLUMN resolved_by TEXT",
  "ALTER TABLE comments ADD COLUMN resolved_by_kind TEXT",
  // Pull request reviews. `verdict` stays approve|reject for the reviews API, plus comment.
  "ALTER TABLE verdicts ADD COLUMN state TEXT",
  "ALTER TABLE verdicts ADD COLUMN commit_id TEXT",
  // The reviewer's teams in the owner's org when they reviewed (`org/team`, JSON): code owners.
  "ALTER TABLE verdicts ADD COLUMN teams TEXT",
];

const INDEXES = `
  CREATE INDEX IF NOT EXISTS reviews_head_ref ON reviews(head_ref) WHERE head_ref IS NOT NULL;
  CREATE INDEX IF NOT EXISTS reviews_head ON reviews(head);
  CREATE INDEX IF NOT EXISTS reviews_head_repo ON reviews(head_repo) WHERE head_key IS NOT NULL;
  CREATE INDEX IF NOT EXISTS comments_review ON comments(review, id);
  CREATE INDEX IF NOT EXISTS verdicts_review ON verdicts(review, id);
`;

// Frozen: version 1 of the Repo DO's "collab" migrations (repo/schema.ts), with the TABLES, COLUMNS and INDEXES it runs.
// Change these tables with a new migration there, never here (src/migrate.ts, docs/selfhost/upgrading.md).
/**
 * Bring a Repo DO's storage to the collab schema. Runs in the constructor after the core tables
 * exist. The copy step runs once (meta.collab_schema), inside one transaction, and is itself
 * idempotent (INSERT OR IGNORE, UPDATE … WHERE … IS NULL).
 */
export function migrateCollab(storage: DurableObjectStorage): void {
  const sql = storage.sql;
  sql.exec(TABLES);
  for (const stmt of COLUMNS) {
    try {
      sql.exec(stmt);
    } catch {
      // already there
    }
  }
  sql.exec(INDEXES);
  const v = Number(
    sql
      .exec<{ v: string }>("SELECT v FROM meta WHERE k = 'collab_schema'")
      .toArray()[0]?.v ?? 0,
  );
  if (v >= COLLAB_SCHEMA) return;
  storage.transactionSync(() => {
    // Every review becomes a pull request with the same number.
    sql.exec(`INSERT OR IGNORE INTO issues (number, pull, title, body, author, author_kind, state, created_at, updated_at, closed_at, closed_by, closed_by_kind)
      SELECT id, 1, title, description, author, author_kind, CASE state WHEN 'merged' THEN 'closed' ELSE 'open' END, created_at, updated_at,
        CASE state WHEN 'merged' THEN updated_at END, merged_by, CASE state WHEN 'merged' THEN 'agent' END FROM reviews`);
    // Verdicts become reviews on the head of the revision they judged.
    sql.exec(`UPDATE verdicts SET state = CASE verdict WHEN 'approve' THEN 'APPROVED' WHEN 'reject' THEN 'CHANGES_REQUESTED' ELSE 'COMMENTED' END
      WHERE state IS NULL`);
    sql.exec(`UPDATE verdicts SET commit_id = (SELECT head FROM revisions r WHERE r.review = verdicts.review AND r.revision = verdicts.revision)
      WHERE commit_id IS NULL`);
    // Approvals of earlier revisions are stale (re-review on push).
    sql.exec(`UPDATE verdicts SET state = 'DISMISSED' WHERE state = 'APPROVED'
      AND revision < (SELECT revision FROM reviews WHERE reviews.id = verdicts.review)`);
    // Comments with a path are review comments, anchored to their revision's head, right side.
    sql.exec(`UPDATE comments SET commit_id = (SELECT head FROM revisions r WHERE r.review = comments.review AND r.revision = comments.revision),
      side = 'RIGHT', original_line = line WHERE path IS NOT NULL AND commit_id IS NULL`);
    sql.exec(
      "UPDATE comments SET original_commit_id = commit_id WHERE original_commit_id IS NULL AND commit_id IS NOT NULL",
    );
    sql.exec(
      "INSERT OR REPLACE INTO meta VALUES ('collab_schema', ?)",
      String(COLLAB_SCHEMA),
    );
  });
}
