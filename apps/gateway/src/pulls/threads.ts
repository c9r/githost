// Review threads (docs/api/pulls.md "Conversations"): a line comment that replies to nothing starts a
// thread; its replies (in_reply_to, always the root) join it. A thread is resolved or not; the
// state lives on its root comment. GitHub resolves threads only through GraphQL
// (resolveReviewThread); ours is REST, GitHub-shaped, and every change is attributed and emitted
// as GitHub's `pull_request_review_thread` webhook event (resolved / unresolved). The gate counts
// unresolved threads for required_conversation_resolution (pulls/gate.ts).
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Actor } from "../repo";
import {
  type CommentData,
  commentRows,
  mustIssue,
  record,
  refuse,
  timeline,
} from "../issues/store";
import type { PullDb } from "./store";
import { autoMergeDue } from "./automerge";

/** Comments shown per thread (a thread longer than this lists its first ones). */
export const THREAD_COMMENTS = 100;

export interface ThreadData {
  root: CommentData;
  comments: CommentData[];
  /** Replies past THREAD_COMMENTS. */
  more: number;
}

const ROOTS = "review = ? AND path IS NOT NULL AND in_reply_to IS NULL";

/** A pull request's threads, oldest first, one page. */
export function threads(
  sql: SqlStorage,
  n: number,
  page: number,
  perPage: number,
): { items: ThreadData[]; total: number } {
  const roots = commentRows(sql, ROOTS, [n], perPage, (page - 1) * perPage);
  const items = roots.map((root) => {
    const replies = commentRows(
      sql,
      "in_reply_to = ?",
      [root.id],
      THREAD_COMMENTS - 1,
      0,
    );
    const all = sql
      .exec<{ k: number }>(
        "SELECT COUNT(*) AS k FROM comments WHERE in_reply_to = ?",
        root.id,
      )
      .one().k;
    return { root, comments: [root, ...replies], more: all - replies.length };
  });
  return {
    items,
    total: sql
      .exec<{ k: number }>(
        `SELECT COUNT(*) AS k FROM comments WHERE ${ROOTS}`,
        n,
      )
      .one().k,
  };
}

/** One thread by its id (the root comment's), or undefined. */
export function thread(
  sql: SqlStorage,
  n: number,
  id: number,
): ThreadData | undefined {
  const root = commentRows(sql, `${ROOTS} AND id = ?`, [n, id], 1, 0)[0];
  if (root === undefined) return undefined;
  const replies = commentRows(
    sql,
    "in_reply_to = ?",
    [root.id],
    THREAD_COMMENTS - 1,
    0,
  );
  const all = sql
    .exec<{ k: number }>(
      "SELECT COUNT(*) AS k FROM comments WHERE in_reply_to = ?",
      root.id,
    )
    .one().k;
  return { root, comments: [root, ...replies], more: all - replies.length };
}

/**
 * Resolve (or unresolve) thread `id` of pull request `n`. May: the pull request's author, the
 * thread's author, or someone with triage (`triage`); on a locked conversation only triage.
 * Already in that state: nothing happens (no event). Returns whether it changed.
 */
export function resolveThread(
  db: PullDb,
  a: Actor,
  n: number,
  id: number,
  resolved: boolean,
  triage: boolean,
  now: number,
): boolean {
  const issue = mustIssue(db.sql, n);
  if (issue.pull === 0) refuse(404, "pull request not found");
  const t = thread(db.sql, n, id) ?? refuse(404, "review thread not found");
  const me = a.name.toLowerCase();
  if (!triage) {
    if (issue.locked === 1)
      refuse(
        403,
        "the conversation is locked: only someone with triage access resolves threads",
      );
    if (me !== issue.author.toLowerCase() && me !== t.root.author.toLowerCase())
      refuse(
        403,
        "only the pull request's author, the thread's author, or someone with triage access resolves a thread",
      );
  }
  if ((t.root.resolvedAt !== null) === resolved) return false;
  db.sql.exec(
    "UPDATE comments SET resolved_at = ?, resolved_by = ?, resolved_by_kind = ? WHERE id = ?",
    resolved ? now : null,
    resolved ? a.name : null,
    resolved ? a.kind : null,
    id,
  );
  // The pull request's row moves (waitingOn, the index); the timeline and GitHub's webhook event.
  db.sql.exec("UPDATE reviews SET dirty = dirty + 1 WHERE id = ?", n);
  const action = resolved ? "resolved" : "unresolved";
  record(
    db,
    a,
    issue,
    "pull_request_review_thread",
    action,
    {
      thread: {
        id,
        path: t.root.path,
        line: t.root.line,
        comments: t.comments.map((c) => c.id),
      },
    },
    now,
    { timeline: false, also: [[t.root.author, "comment"]] },
  );
  timeline(
    db,
    a,
    n,
    `review_thread_${action}`,
    { thread_id: id, path: t.root.path, line: t.root.line },
    now,
  );
  if (resolved) autoMergeDue(db.sql, n, now);
  return true;
}

/** Unresolved threads on pull request `n`, every revision's, outdated ones too (as GitHub counts). */
export function unresolvedThreads(sql: SqlStorage, n: number): number {
  return sql
    .exec<{ k: number }>(
      `SELECT COUNT(*) AS k FROM comments WHERE ${ROOTS} AND resolved_at IS NULL`,
      n,
    )
    .one().k;
}
