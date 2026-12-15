// Pending reviews (docs/api/pulls.md "Pending reviews"): GitHub's draft review. A reviewer starts
// one (POST …/reviews without `event`), adds, edits and deletes line comments that only they can
// see, and submits it with a verdict as one review (POST …/reviews/{id}/events), or deletes it.
//
// Drafts live in their own tables (migrations/collab/0005), never in verdicts or comments, so no
// reader of those can show one to anyone else. Submitting runs the one review path every review
// takes (store.ts submitReview) inside the same transaction, so a submitted draft is exactly a
// review made in one call: one event, one notification, the author rule, the gate. Their ids are
// reserved in verdicts' and comments' AUTOINCREMENT sequences, so a review and its comments keep
// their ids when submitted, as on GitHub. No subrequests here: the Repo DO's own tables.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { ReachAsk } from "../issues/reach";
import { authorCols, commentById, type CommentRow } from "../issues/store";
import { refuse } from "../issues/store";
import type { Actor } from "../repo";
import type { Kind } from "../directory/directory";
import {
  type LineComment,
  mustPull,
  type PullDb,
  type ReviewEvent,
  submitReview,
  type VerdictRow,
} from "./store";

/** Line comments one draft may hold (a direct review takes as many in one call). */
export const MAX_PENDING_COMMENTS = 100;

export type PendingRow = {
  id: number;
  pull: number;
  by: string;
  byKind: Kind;
  byId: number | null;
  byOwner: string | null;
  byOwnerType: "User" | "Bot" | "Organization" | null;
  body: string;
  commitId: string;
  createdAt: number;
  updatedAt: number;
};
const PENDING_COLS =
  "id, pull, by, by_kind AS byKind, by_id AS byId, by_owner AS byOwner, by_owner_type AS byOwnerType, body, commit_id AS commitId, created_at AS createdAt, updated_at AS updatedAt";

/** A draft comment, as a review comment's row (CommentRow) reads: nothing resolved, no reactions. */
const COMMENT_COLS = `c.id, p.pull AS issue, p.by AS author, p.by_kind AS authorKind, p.by_id AS authorId, p.by_owner AS authorOwner,
  p.by_owner_type AS authorOwnerType, c.body, c.created_at AS at, c.updated_at AS updatedAt, c.path, c.line, c.side,
  c.start_line AS startLine, c.start_side AS startSide, c.commit_id AS commitId, c.commit_id AS originalCommitId,
  c.line AS originalLine, c.start_line AS originalStartLine, c.in_reply_to AS inReplyTo, c.review AS pullReview,
  c.revision, c.diff_hunk AS diffHunk, NULL AS resolvedAt, NULL AS resolvedBy, NULL AS resolvedByKind, NULL AS threadResolvedAt, NULL AS reach`;

/**
 * The next id of `table`'s AUTOINCREMENT sequence, taken now: the table never hands it out, so a
 * draft submitted later can be inserted under it.
 */
function reserveId(sql: SqlStorage, table: "verdicts" | "comments"): number {
  sql.exec(
    "INSERT INTO sqlite_sequence (name, seq) SELECT ?, 0 WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = ?)",
    table,
    table,
  );
  sql.exec(
    `UPDATE sqlite_sequence SET seq = MAX(seq, (SELECT IFNULL(MAX(id), 0) FROM ${table})) + 1 WHERE name = ?`,
    table,
  );
  return sql
    .exec<{ seq: number }>(
      "SELECT seq FROM sqlite_sequence WHERE name = ?",
      table,
    )
    .one().seq;
}

/** `login`'s draft on pull request `n`, if they have one. */
export function pendingOf(
  sql: SqlStorage,
  n: number,
  login: string,
): PendingRow | undefined {
  return sql
    .exec<PendingRow>(
      `SELECT ${PENDING_COLS} FROM pending_reviews WHERE pull = ? AND by = ? COLLATE NOCASE`,
      n,
      login,
    )
    .toArray()[0];
}

/** Draft `id` on pull request `n`, only for its author (anyone else: undefined, as if none). */
export function pendingFor(
  sql: SqlStorage,
  n: number,
  id: number,
  login: string,
): PendingRow | undefined {
  const p = sql
    .exec<PendingRow>(
      `SELECT ${PENDING_COLS} FROM pending_reviews WHERE pull = ? AND id = ?`,
      n,
      id,
    )
    .toArray()[0];
  return p !== undefined && p.by.toLowerCase() === login.toLowerCase()
    ? p
    : undefined;
}

/** A draft's comments, in order. */
export function pendingComments(sql: SqlStorage, id: number): CommentRow[] {
  return sql
    .exec<CommentRow>(
      `SELECT ${COMMENT_COLS} FROM pending_comments c JOIN pending_reviews p ON p.id = c.review WHERE c.review = ? ORDER BY c.id`,
      id,
    )
    .toArray();
}

/** Draft comment `id`, only for its author. */
export function pendingCommentFor(
  sql: SqlStorage,
  id: number,
  login: string,
): CommentRow | undefined {
  const c = sql
    .exec<CommentRow>(
      `SELECT ${COMMENT_COLS} FROM pending_comments c JOIN pending_reviews p ON p.id = c.review WHERE c.id = ?`,
      id,
    )
    .toArray()[0];
  return c !== undefined && c.author.toLowerCase() === login.toLowerCase()
    ? c
    : undefined;
}

/** A draft as a review reads: GitHub's PENDING, never submitted. */
export function pendingAsVerdict(p: PendingRow, revision: number): VerdictRow {
  return {
    id: p.id,
    by: p.by,
    byKind: p.byKind,
    verdict: "comment",
    state: "PENDING",
    body: p.body,
    revision,
    commitId: p.commitId,
    at: p.createdAt,
    delegatedBy: null,
    byId: p.byId,
    byOwner: p.byOwner,
    byOwnerType: p.byOwnerType,
    reach: null,
  };
}

/** The revision a commit was this pull request's head at (refused when it never was). */
function revisionOf(sql: SqlStorage, n: number, commit: string): number {
  return (
    sql
      .exec<{ revision: number }>(
        "SELECT revision FROM revisions WHERE review = ? AND head = ? ORDER BY revision DESC LIMIT 1",
        n,
        commit,
      )
      .toArray()[0]?.revision ??
    refuse(422, "commit_id is not a head of this pull request")
  );
}

function mustOpen(sql: SqlStorage, n: number) {
  const r = mustPull(sql, n);
  if (r.state === "merged") refuse(409, "pull request is merged");
  if (r.state === "closed") refuse(422, "pull request is closed");
  return r;
}

function touch(sql: SqlStorage, id: number, now: number) {
  sql.exec("UPDATE pending_reviews SET updated_at = ? WHERE id = ?", now, id);
}

/** Add a line comment (or a reply to a submitted thread) to draft `p`. */
function addComment(
  db: PullDb,
  n: number,
  p: PendingRow,
  c: LineComment,
  now: number,
): number {
  const had = db.sql
    .exec<{ k: number }>(
      "SELECT count(*) AS k FROM pending_comments WHERE review = ?",
      p.id,
    )
    .one().k;
  if (had >= MAX_PENDING_COMMENTS)
    refuse(
      422,
      `a pending review holds at most ${MAX_PENDING_COMMENTS} comments: submit it, then start another`,
    );
  let { path, line, side, startLine, startSide } = c;
  let commit = c.commitId ?? p.commitId;
  let diffHunk = c.diffHunk ?? null;
  let inReplyTo = c.inReplyTo;
  if (inReplyTo !== null) {
    // A reply joins a submitted thread at its root, with the root's anchor (store.ts lineComment).
    const parent = commentById(db.sql, inReplyTo);
    if (parent === undefined || parent.issue !== n || parent.path === null)
      return refuse(404, "comment to reply to not found");
    const root = parent.inReplyTo ?? parent.id;
    const top =
      root === parent.id ? parent : (commentById(db.sql, root) ?? parent);
    if (top.path === null) return refuse(404, "comment to reply to not found");
    path = top.path;
    line = top.line;
    startLine = top.startLine;
    side = top.side ?? "RIGHT";
    startSide = top.startSide;
    commit = top.commitId ?? commit;
    diffHunk = top.diffHunk;
    inReplyTo = root;
  }
  if (startLine !== null && line !== null && startLine > line)
    refuse(422, "start_line must be before line");
  const revision = revisionOf(db.sql, n, commit);
  const id = reserveId(db.sql, "comments");
  db.sql.exec(
    `INSERT INTO pending_comments (id, review, body, path, line, side, start_line, start_side, commit_id, revision, in_reply_to, diff_hunk, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    p.id,
    c.body,
    path,
    line,
    side,
    startLine,
    startLine === null ? null : (startSide ?? side),
    commit,
    revision,
    inReplyTo,
    diffHunk,
    now,
    now,
  );
  touch(db.sql, p.id, now);
  return id;
}

/** Start `a`'s draft on pull request `n`, with its first comments. Returns its id. */
export function startPending(
  db: PullDb,
  a: Actor,
  n: number,
  o: { body: string; commitId: string | null; comments: LineComment[] },
  now: number,
): number {
  const r = mustOpen(db.sql, n);
  if (pendingOf(db.sql, n, a.name) !== undefined)
    refuse(
      422,
      "you already have a pending review on this pull request: add to it, submit it or delete it",
    );
  if (o.comments.length > MAX_PENDING_COMMENTS)
    refuse(
      422,
      `a pending review holds at most ${MAX_PENDING_COMMENTS} comments`,
    );
  const commit = o.commitId ?? r.head;
  revisionOf(db.sql, n, commit);
  const id = reserveId(db.sql, "verdicts");
  const [byId, owner, ownerType] = authorCols(a);
  db.sql.exec(
    `INSERT INTO pending_reviews (id, pull, by, by_kind, by_id, by_owner, by_owner_type, body, commit_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    n,
    a.name,
    a.kind,
    byId,
    owner,
    ownerType,
    o.body,
    commit,
    now,
    now,
  );
  const p = pendingFor(db.sql, n, id, a.name)!;
  for (const c of o.comments) addComment(db, n, p, c, now);
  return id;
}

/** Add a comment to `a`'s draft `id`. Returns the comment's id. */
export function addPendingComment(
  db: PullDb,
  a: Actor,
  n: number,
  id: number,
  c: LineComment,
  now: number,
): number {
  mustOpen(db.sql, n);
  const p =
    pendingFor(db.sql, n, id, a.name) ?? refuse(404, "review not found");
  return addComment(db, n, p, c, now);
}

export function editPending(
  db: PullDb,
  a: Actor,
  n: number,
  id: number,
  body: string,
  now: number,
): void {
  if (pendingFor(db.sql, n, id, a.name) === undefined)
    refuse(404, "review not found");
  db.sql.exec(
    "UPDATE pending_reviews SET body = ?, updated_at = ? WHERE id = ?",
    body,
    now,
    id,
  );
}

/** Delete `a`'s draft and its comments: nobody else ever saw them, so nothing is recorded. */
export function deletePending(
  db: PullDb,
  a: Actor,
  n: number,
  id: number,
): PendingRow {
  const p =
    pendingFor(db.sql, n, id, a.name) ?? refuse(404, "review not found");
  db.sql.exec("DELETE FROM pending_comments WHERE review = ?", id);
  db.sql.exec("DELETE FROM pending_reviews WHERE id = ?", id);
  return p;
}

export function editPendingComment(
  db: PullDb,
  a: Actor,
  id: number,
  body: string,
  now: number,
): void {
  const c =
    pendingCommentFor(db.sql, id, a.name) ?? refuse(404, "comment not found");
  db.sql.exec(
    "UPDATE pending_comments SET body = ?, updated_at = ? WHERE id = ?",
    body,
    now,
    id,
  );
  touch(db.sql, c.pullReview ?? 0, now);
}

export function deletePendingComment(
  db: PullDb,
  a: Actor,
  id: number,
  now: number,
): void {
  const c =
    pendingCommentFor(db.sql, id, a.name) ?? refuse(404, "comment not found");
  db.sql.exec("DELETE FROM pending_comments WHERE id = ?", id);
  touch(db.sql, c.pullReview ?? 0, now);
}

/**
 * Submit `a`'s draft `id` as one review, through submitReview (the author rule, the gate's
 * reviewer cap, one event and one notification), keeping its id and its comments' ids and
 * anchors. Its verdict is recorded on the head the draft was started on: after a push, an
 * approval is stale where the rule dismisses stale reviews, as on GitHub.
 */
export function submitPending(
  db: PullDb,
  a: Actor,
  n: number,
  id: number,
  o: {
    event: ReviewEvent;
    body: string | null;
    teams?: string[] | undefined;
    /** How each agent the summary or a pending comment mentions hears it: nothing is sent until
     *  now, so the ask made at submit covers every text (issues/reach.ts). */
    reach?: ReachAsk | undefined;
  },
  now: number,
): number {
  mustOpen(db.sql, n);
  const p =
    pendingFor(db.sql, n, id, a.name) ?? refuse(404, "review not found");
  const comments = pendingComments(db.sql, id);
  const body = o.body ?? p.body;
  if (o.event !== "APPROVE" && body.trim() === "" && comments.length === 0)
    refuse(422, "body is required for REQUEST_CHANGES and COMMENT");
  db.sql.exec("DELETE FROM pending_comments WHERE review = ?", id);
  db.sql.exec("DELETE FROM pending_reviews WHERE id = ?", id);
  return submitReview(
    db,
    a,
    n,
    {
      event: o.event,
      body,
      commitId: null,
      teams: o.teams,
      id,
      comments: comments.map((c) => ({
        id: c.id,
        body: c.body,
        path: c.path ?? "",
        line: c.line,
        side: c.side ?? "RIGHT",
        startLine: c.startLine,
        startSide: c.startSide,
        // Already a thread's root: replies were anchored when added.
        inReplyTo: c.inReplyTo,
        commitId: c.commitId,
        diffHunk: c.diffHunk,
      })),
      keepCommits: true,
      reach: o.reach,
      // On the head it was started on: an approval of an older head is stale, as on GitHub.
      at: { commit: p.commitId, revision: revisionOf(db.sql, n, p.commitId) },
    },
    now,
  );
}
