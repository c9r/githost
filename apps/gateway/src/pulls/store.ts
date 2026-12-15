// The pull part of a pull request, in the Repo DO. A pull request is an issue (../issues/store.ts)
// plus a `reviews` row with the same number: the review model refs/for pushes always used,
// extended. Synchronous, inside the caller's transaction.
//
// Names: on the surface it is only ever a pull request. `reviews` and `refs/reviews/<n>` are
// internal; each act's event is the pull_request family's, from record(). (The old `review.*`
// events were removed in v0.3.0; repo_events rows from before keep them, and every reader leaves
// them out.)
import { turnAt } from "./turns";
import type { SqlStorage } from "@cloudflare/workers-types";
import { emitActorStep, retargeted } from "./mergeable";
import { actorOf } from "../events/emit";
import { forgetPull, watchMerge } from "../overlap/store";
import { pendMerge } from "../watches/store";
import { type PullProvenance, pullProvenance } from "../provenance/store";
import type { Kind } from "../directory/directory";
import type { Association } from "../auth/can";
import type { Actor, Reason, ReviewRow, Update } from "../repo";
import { ZERO_ID } from "../wire";
import {
  actorDecider,
  askReview,
  mergeDecisionHolds,
  reopenMerge,
  reviewCheck,
  settleBy,
  decisionDbOf,
  withdrawReview,
} from "../repo/decisions";
import {
  type Blocker,
  gate,
  MAX_REVIEWERS,
  type Methods,
  ruleFor,
  type Who,
} from "./gate";
import { type HeadChecks, headChecks, requiredFailing } from "./checks";
import { autoMergeDue, disableAutoMerge, pusherMayMerge } from "./automerge";
import {
  type Choices,
  judgeAsk,
  type ReachAsk,
  storedReach,
} from "../issues/reach";
import {
  dequeue,
  type Entry,
  entryOf,
  entryWithPosition,
  groupChecks,
  type ListedEntry,
  queueChecksChanged,
  queueOf,
} from "./queue";
import {
  type CommentData,
  type Db,
  type IssueData,
  type IssuePatch,
  authorCols,
  commentById,
  commentRows,
  getIssue,
  insertIssue,
  mustIssue,
  record,
  refuse,
  refuseTrackingPast,
  assignIssue,
  closeFromPull,
  crossReference,
  timeline,
  updateIssue,
} from "../issues/store";

export interface PullDb extends Db {
  cur(ref: string): string;
  apply(a: Actor, u: Update, reason: Reason, now: number): void;
}

/** A list kept as JSON text: NULL when there is none or it is empty. */
const listJson = (xs: readonly unknown[] | undefined): string | null =>
  xs === undefined || xs.length === 0 ? null : JSON.stringify(xs);

export const reviewRef = (id: number) => `refs/reviews/${id}`;
export const pullRef = (id: number) => `refs/pull/${id}/head`;

/** Title and description come from the issue part. */
export const REVIEW_COLS = `r.id, i.title, i.body AS description, r.target, r.topic, r.author, r.author_kind AS authorKind, r.author_id AS authorId, r.author_owner AS authorOwner, r.author_owner_type AS authorOwnerType, r.state, r.head, r.base, r.revision,
  r.merged_oid AS mergedOid, r.merged_by AS mergedBy, r.created_at AS createdAt, r.updated_at AS updatedAt, r.waiting_on AS waitingOn`;
export const REVIEW_FROM = "reviews r JOIN issues i ON i.number = r.id";

/** `checks`: the head's checks as JSON (pulls/checks.ts HeadChecks), kept with waiting_on. */
export type PullRow = ReviewRow & {
  headRef: string | null;
  /** Written only as 0 or 1. */
  draft: 0 | 1;
  mergeMethod: string | null;
  checks: string | null;
  /** A pull request from a fork: the fork (`owner/name`) and its storage key; headRef is its branch. */
  headRepo: string | null;
  headKey: string | null;
  /** When the fork was deleted, or null. */
  headGone: number | null;
  /** pulls/automerge.ts AutoMerge as JSON, or null. */
  autoMerge: string | null;
  /** author_association when it opened (NULL: opened before it was kept; read as COLLABORATOR). */
  authorAssociation: Association | null;
};
const PULL_COLS = `${REVIEW_COLS}, r.head_ref AS headRef, r.draft, r.merge_method AS mergeMethod, r.checks, r.head_repo AS headRepo, r.head_key AS headKey, r.head_gone AS headGone, r.auto_merge AS autoMerge, r.author_association AS authorAssociation`;

export type PullData = {
  pull: PullRow;
  issue: IssueData;
  reviewComments: number;
  commits: number;
  checked: string | null;
  // Single-pull reads only (getPull), not lists.
  codeOwnersRequired?: boolean | undefined;
  provenance?: PullProvenance | undefined;
  /** Does its base merge through a queue, and its entry there (pulls/queue.ts). */
  queueRequired: boolean;
  queue:
    | (Entry & { position: number; checks?: ListedEntry["checks"] })
    | undefined;
};

/** Rows as SQL returns them: `waitingOn` is JSON text. */
type Raw<T> = Omit<T, "waitingOn"> & { waitingOn: string | null };
export function parseRow<T extends { waitingOn: WaitingOn | null }>(
  r: Raw<T>,
): T {
  return {
    ...r,
    waitingOn:
      r.waitingOn === null ? null : (JSON.parse(r.waitingOn) as WaitingOn),
  } as T;
}

export function review(sql: SqlStorage, id: number): ReviewRow | undefined {
  const r = sql
    .exec<Raw<ReviewRow>>(
      `SELECT ${REVIEW_COLS} FROM ${REVIEW_FROM} WHERE r.id = ?`,
      id,
    )
    .toArray()[0];
  return r === undefined ? undefined : parseRow(r);
}

export function pullRow(sql: SqlStorage, id: number): PullRow | undefined {
  const r = sql
    .exec<Raw<PullRow>>(
      `SELECT ${PULL_COLS} FROM ${REVIEW_FROM} WHERE r.id = ?`,
      id,
    )
    .toArray()[0];
  return r === undefined ? undefined : parseRow(r);
}

// ---- who a pull request waits on ----

export type WaitingOn = {
  kind: "author" | "reviewers" | "merger" | "nobody";
  logins: string[];
};

/**
 * nobody: closed or merged. author: a draft (GitHub asks no one to review one: the next step is
 * the author's, marking it ready), a required check failing at the head, changes requested, a
 * conflict, or a reviewer spoke since the last push. merger: approved and not known to conflict
 * (logins: the approvers, who may merge). reviewers: otherwise (logins: requested reviewers, else
 * earlier reviewers). The one place this is decided: the stored `waiting_on` every reader gets
 * (GET pull, the lists, the review index, MCP) is this, kept current by refreshWaiting.
 */
export function waitingOn(
  sql: SqlStorage,
  n: number,
  checks?: HeadChecks,
): WaitingOn | undefined {
  const r = sql
    .exec<{
      state: string;
      author: string;
      revision: number;
      head: string;
      target: string;
      checked: string | null;
      draft: number;
    }>(
      "SELECT state, author, revision, head, target, checked, draft FROM reviews WHERE id = ?",
      n,
    )
    .toArray()[0];
  if (r === undefined) return undefined;
  if (r.state === "merged" || r.state === "closed")
    return { kind: "nobody", logins: [] };
  // A draft: still the author's, whatever reviewers or checks have said so far.
  if (r.draft !== 0) return { kind: "author", logins: [r.author] };
  // A required check failing at the head: the author owes a fix, whatever the reviews say.
  if (
    requiredFailing(
      checks !== undefined ? checks : headChecks(sql, r.head, r.target),
    )
  )
    return { kind: "author", logins: [r.author] };
  const conflict =
    r.checked === null
      ? undefined
      : (JSON.parse(r.checked) as { head: string; mergeable: string });
  const conflicted =
    conflict?.head === r.head && conflict.mergeable === "conflict";
  if (r.state === "approved") {
    if (conflicted) return { kind: "author", logins: [r.author] };
    const approvers = sql
      .exec<{ by: string }>(
        "SELECT DISTINCT by FROM verdicts WHERE review = ? AND revision = ? AND state = 'APPROVED' ORDER BY by",
        n,
        r.revision,
      )
      .toArray()
      .map((v) => v.by);
    return { kind: "merger", logins: approvers };
  }
  if (conflicted) return { kind: "author", logins: [r.author] };
  // Turn-taking: whoever spoke last is waiting for the other side. The author speaks by pushing
  // or commenting; anyone else by commenting or reviewing. Agents answer a change request in
  // words as often as in commits, so an author's reply hands it back even after CHANGES_REQUESTED.
  const A = r.author;
  // Times are milliseconds since the epoch: 0 is "nobody has".
  const lastOther =
    sql
      .exec<{ at: number | null }>(
        "SELECT MAX(at) AS at FROM (SELECT at FROM comments WHERE review = ? AND author != ? UNION ALL SELECT at FROM verdicts WHERE review = ? AND by != ?)",
        n,
        A,
        n,
        A,
      )
      .one().at ?? 0;
  const authorAt = (before: number) =>
    sql
      .exec<{ at: number | null }>(
        "SELECT MAX(at) AS at FROM (SELECT at FROM comments WHERE review = ? AND author = ? UNION ALL SELECT at FROM revisions WHERE review = ? AND revision > 1) WHERE at <= ?",
        n,
        A,
        n,
        before,
      )
      .one().at ?? 0;
  const lastAuthor = authorAt(Number.MAX_SAFE_INTEGER);
  if (lastOther > 0 && lastOther >= lastAuthor)
    return { kind: "author", logins: [A] };
  if (r.state === "rejected" && lastOther === 0)
    return { kind: "author", logins: [A] };
  // The author answered (or nobody has spoken): the reviewers who spoke in the last round, and
  // anyone whose review is requested.
  const since = lastOther > 0 ? authorAt(lastOther) : 0;
  const logins = new Set(
    sql
      .exec<{ login: string }>(
        `SELECT login FROM pull_reviewers WHERE pull = ?
         UNION SELECT author FROM comments WHERE review = ? AND author != ? AND at > ? AND at <= ?
         UNION SELECT by FROM verdicts WHERE review = ? AND by != ? AND at > ? AND at <= ?`,
        n,
        n,
        A,
        since,
        lastOther,
        n,
        A,
        since,
        lastOther,
      )
      .toArray()
      .map((x) => x.login),
  );
  return { kind: "reviewers", logins: [...logins].sort() };
}

/** Recompute `waiting_on` and `checks` for reviews the index hasn't seen yet (dirty): bounded, in-DO. */
export function refreshWaiting(sql: SqlStorage): void {
  for (const { id } of sql
    .exec<{ id: number }>(
      "SELECT id FROM reviews WHERE dirty > 0 ORDER BY id LIMIT 100",
    )
    .toArray())
    refreshOne(sql, id);
}

/** Store review `id`'s current checks and waitingOn; true if either changed. */
function refreshOne(sql: SqlStorage, id: number): boolean {
  const r = sql
    .exec<{ head: string; target: string; state: string }>(
      "SELECT head, target, state FROM reviews WHERE id = ?",
      id,
    )
    .toArray()[0];
  if (r === undefined) return false;
  const c =
    r.state === "merged" || r.state === "closed"
      ? null
      : headChecks(sql, r.head, r.target);
  const w = waitingOn(sql, id, c);
  const cj = c === null ? null : JSON.stringify(c);
  const wj = w === undefined ? null : JSON.stringify(w);
  return (
    sql.exec(
      "UPDATE reviews SET waiting_on = ?, checks = ? WHERE id = ? AND (waiting_on IS NOT ? OR checks IS NOT ?)",
      wj,
      cj,
      id,
      wj,
      cj,
    ).rowsWritten > 0
  );
}

/** Pull requests one call of headChecksChanged refreshes; the rest go on as a step. */
export const HEAD_CHECKS_PAGE = 20;

/**
 * CI's hook: a check run, job or commit status at `sha` changed (ci/store.ts calls this inside the
 * same transaction). Open pull requests whose head is `sha` get their checks and waitingOn
 * recomputed; those that changed are marked for the index (the Repo DO's flush sends them).
 * Emits no attributed event (CI's own is the attributed write) and leaves updated_at alone.
 * Bounded: HEAD_CHECKS_PAGE pull requests numbered above `after`, and past them one
 * `collab.mergeable` `head` step, githost's own, for the rest (pulls/mergeable.ts). Returns the
 * numbers that changed. Never throws: it runs inside CI's transaction, and a pulls error must not
 * roll back (and so stall) the CI write; the row then catches up on the next change.
 */
export function headChecksChanged(
  sql: SqlStorage,
  sha: string,
  after = 0,
): number[] {
  // A merge queue group whose head this is may pass or fail (pulls/queue.ts; never throws). Once,
  // on the first page.
  if (after === 0) queueChecksChanged(sql, sha, Date.now());
  let ids: number[];
  try {
    const rows = sql
      .exec<{ id: number }>(
        "SELECT id FROM reviews WHERE head = ? AND state NOT IN ('merged', 'closed') AND id > ? ORDER BY id LIMIT ?",
        sha,
        after,
        HEAD_CHECKS_PAGE + 1,
      )
      .toArray()
      .map((x) => x.id);
    ids = rows.slice(0, HEAD_CHECKS_PAGE);
    const last = ids.at(-1);
    if (rows.length > HEAD_CHECKS_PAGE && last !== undefined)
      emitActorStep(
        sql,
        actorOf("githost", "app"),
        { op: "head", sha, after: last },
        Date.now(),
      );
  } catch {
    return []; // no pull tables yet
  }
  const changed: number[] = [];
  for (const id of ids) {
    try {
      if (!refreshOne(sql, id)) continue;
      sql.exec("UPDATE reviews SET dirty = dirty + 1 WHERE id = ?", id);
      changed.push(id);
    } catch (e) {
      console.error(
        `pulls: headChecksChanged(${sha}) #${id}: ${(e as Error).message}`,
      );
    }
  }
  // A check that passes may be the last thing an auto-merge waits for (never throws).
  for (const id of ids) autoMergeDue(sql, id, Date.now());
  return changed;
}

// ---- requested reviewers ----

/** Review requests a pull request holds at once (people and teams); a new one past it is refused. */
export const MAX_REVIEW_REQUESTS = 100;

/** The requests a pull request can still take before MAX_REVIEW_REQUESTS. */
export function reviewRequestRoom(sql: SqlStorage, n: number): number {
  const had =
    sql
      .exec<{ n: number }>(
        "SELECT count(*) AS n FROM pull_reviewers WHERE pull = ?",
        n,
      )
      .toArray()[0]?.n ?? 0;
  return Math.max(0, MAX_REVIEW_REQUESTS - had);
}

const tooManyRequests = (): never =>
  refuse(
    422,
    `a pull request has at most ${MAX_REVIEW_REQUESTS} requested reviewers: remove one first`,
  );

export function requestedReviewers(
  sql: SqlStorage,
  n: number,
): { login: string; kind: Kind }[] {
  return sql
    .exec<{ login: string; kind: Kind }>(
      "SELECT login, kind FROM pull_reviewers WHERE pull = ? ORDER BY login LIMIT ?",
      n,
      MAX_REVIEW_REQUESTS,
    )
    .toArray();
}

export function requestReviewers(
  db: PullDb,
  a: Actor,
  n: number,
  who: { login: string; kind: Kind }[],
  remove: boolean,
  now: number,
  ctx: {
    extra?: Record<string, unknown> | undefined;
    self?: string | undefined;
  } = {},
): void {
  const r = mustPull(db.sql, n);
  for (const given of who) {
    if (!remove && given.login.toLowerCase() === r.author.toLowerCase())
      refuse(422, "the author cannot be a reviewer of their own pull request");
    // Logins are case-insensitive: the request as stored, under whatever casing it was named
    // (a removal names it as the caller typed it).
    const stored = db.sql
      .exec<{ login: string; kind: Kind }>(
        "SELECT login, kind FROM pull_reviewers WHERE pull = ? AND lower(login) = ?",
        n,
        given.login.toLowerCase(),
      )
      .toArray()[0];
    if (remove ? stored === undefined : stored !== undefined) continue;
    const w = stored ?? given;
    if (!remove && reviewRequestRoom(db.sql, n) === 0) tooManyRequests();
    if (remove)
      db.sql.exec(
        "DELETE FROM pull_reviewers WHERE pull = ? AND login = ?",
        n,
        w.login,
      );
    else
      db.sql.exec(
        "INSERT INTO pull_reviewers (pull, login, kind) VALUES (?, ?, ?)",
        n,
        w.login,
        w.kind,
      );
    const issue = mustIssue(db.sql, n);
    record(
      db,
      a,
      issue,
      "pull_request",
      remove ? "review_request_removed" : "review_requested",
      {
        requested_reviewer: w.login,
        requested_reviewer_kind: w.kind,
        ...ctx.extra,
      },
      now,
      {
        // The reviewer is told of a removal too, so requested-then-removed nets to nothing (events/slots.ts).
        also: [[w.login, "review_requested"]],
        mine: [
          [
            w.login,
            remove
              ? { now: { review: "0" }, was: { review: "1" } }
              : { now: { review: "1" }, was: { review: "0" } },
          ],
        ],
        ...(!remove && ctx.self === w.login ? { self: w.login } : {}),
      },
    );
    // Delegation (repo/decisions.ts): each request is a review decision.
    if (remove) withdrawReview(db, a, n, w.login, now);
    else
      askReview(
        db,
        a,
        n,
        {
          title: issue.title,
          target: r.target,
          author: r.author,
          authorKind: r.authorKind,
        },
        w,
        now,
      );
  }
  db.sql.exec(
    "UPDATE reviews SET updated_at = ?, dirty = dirty + 1 WHERE id = ?",
    now,
    n,
  );
}

/**
 * A review decision changed hands (delegated or taken back): the requested
 * reviewer moves from `from` to `to`, with GitHub's events, so `gh pr status` and
 * review-requested searches show the new holder. The author is never requested.
 */
export function swapReviewer(
  db: PullDb | Db,
  a: Actor,
  n: number,
  from: string,
  to: { login: string; kind: Kind },
  now: number,
): void {
  const r = mustPull(db.sql, n);
  const issue = mustIssue(db.sql, n);
  const fromKind =
    db.sql
      .exec<{ kind: Kind }>(
        "SELECT kind FROM pull_reviewers WHERE pull = ? AND login = ?",
        n,
        from,
      )
      .toArray()[0]?.kind ?? null;
  if (
    db.sql.exec(
      "DELETE FROM pull_reviewers WHERE pull = ? AND login = ?",
      n,
      from,
    ).rowsWritten > 0
  )
    record(
      db,
      a,
      issue,
      "pull_request",
      "review_request_removed",
      {
        requested_reviewer: from,
        requested_reviewer_kind: fromKind,
        delegated_to: to.login,
        delegated_to_kind: to.kind,
      },
      now,
    );
  if (to.login.toLowerCase() === r.author.toLowerCase()) return;
  if (
    db.sql
      .exec(
        "SELECT 1 FROM pull_reviewers WHERE pull = ? AND lower(login) = ?",
        n,
        to.login.toLowerCase(),
      )
      .toArray().length > 0
  )
    return;
  if (reviewRequestRoom(db.sql, n) === 0) tooManyRequests();
  db.sql.exec(
    "INSERT INTO pull_reviewers (pull, login, kind) VALUES (?, ?, ?)",
    n,
    to.login,
    to.kind,
  );
  record(
    db,
    a,
    issue,
    "pull_request",
    "review_requested",
    {
      requested_reviewer: to.login,
      requested_reviewer_kind: to.kind,
      delegated_by: from,
      delegated_by_kind: fromKind,
    },
    now,
    { also: [[to.login, "review_requested"]] },
  );
  db.sql.exec(
    "UPDATE reviews SET updated_at = ?, dirty = dirty + 1 WHERE id = ?",
    now,
    n,
  );
}

export const mustPull = (sql: SqlStorage, n: number) =>
  pullRow(sql, n) ?? refuse(404, "pull request not found");

/** Each pull row with its issue's data; a row whose issue isn't among `issues` is left out. */
export function pullData(
  sql: SqlStorage,
  rows: PullRow[],
  issues: IssueData[],
): PullData[] {
  // The merge queue, per base (one rule lookup each) and per pull (one indexed read): lists carry it too.
  type Queue = ReturnType<typeof queueOf>;
  const queues = new Map<string, Queue>();
  const queueAt = (base: string): Queue => {
    if (queues.has(base)) return queues.get(base);
    const q = queueOf(sql, base);
    queues.set(base, q);
    return q;
  };
  // With its merge group's required checks (rows of this DO), so the pull request page shows them
  // without asking CI again.
  const entry = (p: PullRow, q: NonNullable<Queue>) => {
    const e = entryWithPosition(sql, p.id);
    return e === undefined
      ? undefined
      : { ...e, checks: groupChecks(sql, e, q.contexts, q.runner) };
  };
  return rows.flatMap((p) => {
    const issue = issues.find((i) => i.number === p.id);
    if (issue === undefined) return [];
    const q = queueAt(p.target);
    return [
      {
        pull: p,
        issue,
        reviewComments: sql
          .exec<{ n: number }>(
            "SELECT COUNT(*) AS n FROM comments WHERE review = ? AND path IS NOT NULL",
            p.id,
          )
          .one().n,
        commits: 0,
        checked: sql
          .exec<{ checked: string | null }>(
            "SELECT checked FROM reviews WHERE id = ?",
            p.id,
          )
          .one().checked,
        queueRequired: q !== undefined,
        queue: q === undefined ? undefined : entry(p, q),
      },
    ];
  });
}

export function getPull(sql: SqlStorage, n: number): PullData | undefined {
  const p = pullRow(sql, n);
  if (p === undefined) return undefined;
  const i = getIssue(sql, n);
  if (i === undefined) return undefined;
  // Whether the base's rule needs code owners' approval (pulls/routes.ts live() asks the engine
  // for owners only then, or when they aren't known yet for this head and tip).
  // Ours: the pull's sessions and pushing agents (provenance/store.ts); single-pull reads only,
  // not lists, so a page of 100 pulls does no provenance reads.
  const [d] = pullData(sql, [p], [i]);
  if (d === undefined) throw new Error(`pullData gave nothing for pull ${n}`);
  return {
    ...d,
    codeOwnersRequired:
      ruleFor(sql, p.target)?.rule.reviews?.codeOwners === true,
    provenance: pullProvenance(sql, p),
  };
}

export interface PullQuery {
  state: "open" | "closed" | "all";
  // Unset filters are undefined: the route reads a missing or empty query parameter as unset.
  head: string | undefined;
  /** Ours: only pull requests from these branches (head_ref), as the branch list asks for its page's. */
  heads?: readonly string[] | undefined;
  base: string | undefined;
  sort: "created" | "updated" | "popularity" | "long-running";
  direction: "asc" | "desc";
  page: number;
  perPage: number;
}

export function listPulls(
  sql: SqlStorage,
  q: PullQuery,
  load: (rows: { number: number }[]) => IssueData[],
): { items: PullData[]; total: number } {
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (q.state !== "all") {
    where.push("i.state = ?");
    args.push(q.state);
  }
  if (q.head !== undefined) {
    where.push("r.head_ref = ?");
    args.push(q.head);
  }
  if (q.heads !== undefined) {
    where.push("r.head_ref IN (SELECT value FROM json_each(?))");
    args.push(JSON.stringify(q.heads));
  }
  if (q.base !== undefined) {
    where.push("r.target = ?");
    args.push(q.base);
  }
  const w = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
  const key =
    q.sort === "updated"
      ? "i.updated_at"
      : q.sort === "popularity"
        ? "(SELECT COUNT(*) FROM comments c WHERE c.review = r.id)"
        : q.sort === "long-running"
          ? "(COALESCE(i.closed_at, 9e15) - i.created_at)"
          : "r.id";
  const dir = q.direction === "asc" ? "ASC" : "DESC";
  const rows = sql
    .exec<Raw<PullRow>>(
      `SELECT ${PULL_COLS} FROM ${REVIEW_FROM} ${w} ORDER BY ${key} ${dir}, r.id ${dir} LIMIT ? OFFSET ?`,
      ...args,
      q.perPage,
      (q.page - 1) * q.perPage,
    )
    .toArray()
    .map((r) => parseRow<PullRow>(r));
  const total = sql
    .exec<{ n: number }>(
      `SELECT COUNT(*) AS n FROM ${REVIEW_FROM} ${w}`,
      ...args,
    )
    .one().n;
  return {
    items: pullData(sql, rows, load(rows.map((r) => ({ number: r.id })))),
    total,
  };
}

/**
 * The pull requests associated with commit `sha` (GET …/commits/:sha/pulls): those that landed as
 * it (merged_oid: the merge commit, the squash commit, or a rebase's tip) and the open ones whose
 * head it is, newest first. Two indexed lookups (reviews_merged_oid, reviews_head) under one
 * UNION, so the cost doesn't grow with the repository's pull requests.
 */
export function commitPulls(
  sql: SqlStorage,
  sha: string,
  p: { page: number; perPage: number },
  load: (rows: { number: number }[]) => IssueData[],
): { items: PullData[]; total: number } {
  const ids = `SELECT id FROM reviews WHERE merged_oid = ? UNION SELECT id FROM reviews WHERE head = ? AND state NOT IN ('merged', 'closed')`;
  const rows = sql
    .exec<Raw<PullRow>>(
      `SELECT ${PULL_COLS} FROM ${REVIEW_FROM} WHERE r.id IN (${ids}) ORDER BY r.id DESC LIMIT ? OFFSET ?`,
      sha,
      sha,
      p.perPage,
      (p.page - 1) * p.perPage,
    )
    .toArray()
    .map((r) => parseRow<PullRow>(r));
  const total = sql
    .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM (${ids})`, sha, sha)
    .one().n;
  return {
    items: pullData(sql, rows, load(rows.map((r) => ({ number: r.id })))),
    total,
  };
}

// ---- opening and updating ----

export interface Open {
  title: string;
  body: string;
  target: string;
  topic: string;
  /** The branch a pull request tracks (`refs/heads/x`), or null for refs/for pushes. */
  headRef: string | null;
  head: string;
  draft: boolean;
  /** From a fork: its `owner/name` and storage key (its objects already adopted into this repository). */
  headRepo?: string | undefined;
  headKey?: string | undefined;
  /** The author's association with this repository (auth/can.ts association); CONTRIBUTOR is decided here. */
  association?: Association | undefined;
}

/** Open a pull request: the issue part, the pull part, revision 1, `refs/reviews/<n>`, events. */
export function openPull(db: PullDb, a: Actor, p: Open, now: number): number {
  if (p.headRef !== null) {
    if (p.headRef === p.target && p.headRepo === undefined)
      refuse(422, "head and base must differ");
    const dup = db.sql
      .exec<{ id: number }>(
        "SELECT r.id FROM reviews r JOIN issues i ON i.number = r.id WHERE r.head_ref = ? AND r.target = ? AND r.head_repo IS ? AND r.head_gone IS NULL AND i.state = 'open'",
        p.headRef,
        p.target,
        p.headRepo ?? null,
      )
      .toArray()[0];
    if (dup !== undefined)
      refuse(
        422,
        `a pull request already exists for ${p.headRef.replace(/^refs\/heads\//, "")}: #${dup.id}`,
      );
    if (p.headRepo === undefined) refuseTrackingPast(db.sql, p.headRef);
  }
  const base = db.cur(p.target);
  const baseOrNull = base === ZERO_ID ? null : base;
  // NONE who has had a pull request merged here before is a CONTRIBUTOR (GitHub's sense).
  const assoc: Association =
    (p.association ?? "COLLABORATOR") === "NONE" &&
    db.sql
      .exec(
        "SELECT 1 FROM reviews WHERE author = ? AND state = 'merged' LIMIT 1",
        a.name,
      )
      .toArray().length > 0
      ? "CONTRIBUTOR"
      : (p.association ?? "COLLABORATOR");
  const n = insertIssue(
    db,
    a,
    { title: p.title, body: p.body, pull: true },
    now,
  );
  db.sql.exec(
    `INSERT INTO reviews (id, title, description, target, topic, author, author_kind, state, head, base, revision, created_at, updated_at, head_ref, draft, head_repo, head_key, author_association)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
    n,
    p.title,
    p.body,
    p.target,
    p.topic,
    a.name,
    a.kind,
    p.head,
    baseOrNull,
    now,
    now,
    p.headRef,
    p.draft ? 1 : 0,
    p.headRepo ?? null,
    p.headKey ?? null,
    assoc,
  );
  db.sql.exec(
    "INSERT INTO revisions VALUES (?, 1, ?, ?, ?, ?)",
    n,
    p.head,
    baseOrNull,
    a.name,
    now,
  );
  // The author's id and Bot owner: the author rule (auth/can.ts isAuthorish) for every review path.
  const owner = a.owner ?? null;
  db.sql.exec(
    "UPDATE reviews SET author_id = ?, author_owner = ?, author_owner_type = ?, author_chain = ? WHERE id = ?",
    a.id ?? null,
    owner,
    owner === null ? null : (a.ownerType ?? null),
    listJson(a.chain),
    n,
  );
  // V2: and its chain, which caps it in CI's fork-run approval (ci/store.ts writesHere).
  const ref = reviewRef(n);
  db.apply(a, { ref, old: db.cur(ref), new: p.head }, "review", now);
  record(
    db,
    a,
    mustIssue(db.sql, n),
    "pull_request",
    "opened",
    {
      head: p.head,
      base: p.target,
      head_ref: p.headRef,
      ...(p.headRepo === undefined ? {} : { head_repo: p.headRepo }),
    },
    now,
    {
      text: p.body,
    },
  );
  crossReference(db, a, mustIssue(db.sql, n), p.body, now);
  return n;
}

/**
 * A new head: a new revision, back to `open`, and earlier approvals dismissed (re-review on
 * push). Their verdicts stay in history with state DISMISSED.
 */
export function newRevision(
  db: PullDb,
  a: Actor,
  n: number,
  head: string,
  description: string | null,
  now: number,
): void {
  const r = mustPull(db.sql, n);
  if (r.head === head) return;
  const base = db.cur(r.target);
  const baseOrNull = base === ZERO_ID ? null : base;
  const revision = r.revision + 1;
  const state = r.state === "closed" || r.state === "merged" ? r.state : "open";
  db.sql.exec(
    "UPDATE reviews SET head = ?, base = ?, revision = ?, state = ?, updated_at = ?, dirty = dirty + 1 WHERE id = ?",
    head,
    baseOrNull,
    revision,
    state,
    now,
    n,
  );
  db.sql.exec(
    "UPDATE issues SET body = COALESCE(?, body), updated_at = ? WHERE number = ?",
    description,
    now,
    n,
  );
  db.sql.exec(
    "INSERT INTO revisions VALUES (?, ?, ?, ?, ?, ?)",
    n,
    revision,
    head,
    baseOrNull,
    a.name,
    turnAt(db.sql, n, now),
  );
  // Stale approvals are dismissed unless the base's protection rule keeps them.
  const keep = ruleFor(db.sql, r.target)?.rule.reviews?.dismissStale === false;
  if (!keep)
    db.sql.exec(
      "UPDATE verdicts SET state = 'DISMISSED' WHERE review = ? AND state = 'APPROVED'",
      n,
    );
  const ref = reviewRef(n);
  db.apply(a, { ref, old: db.cur(ref), new: head }, "review", now);
  // Queued at the old head: it leaves; auto-merge stays on, so the new head enters when ready.
  dequeue(
    db,
    a,
    n,
    "UNKNOWN_REMOVAL_REASON",
    now,
    "a new commit was pushed",
    true,
  );
  record(
    db,
    a,
    mustIssue(db.sql, n),
    "pull_request",
    "synchronize",
    { before: r.head, after: head, revision },
    now,
  );
  // Auto-merge: a push by someone who can't merge into the base turns it off (GitHub's rule);
  // otherwise the new head may already be mergeable.
  // An auto-merge turned on by approving a merge decision is for the head that was approved:
  // whenever it is turned off by a push, the decision opens again.
  const am = autoMergeOfRaw(db.sql, n);
  if (!pusherMayMerge(db.sql, a.name)) {
    if (
      disableAutoMerge(
        db,
        a,
        n,
        "a new commit was pushed by someone without write access",
        now,
      ) &&
      am?.decision !== undefined
    )
      reopenMerge(
        db,
        a,
        am.decision,
        now,
        "a commit was pushed by someone without write access, which turned auto-merge off",
      );
  } else {
    if (am?.decision !== undefined && am.approvedHead !== head) {
      disableAutoMerge(
        db,
        a,
        n,
        "a new commit was pushed after the merge was approved: ask again",
        now,
      );
      reopenMerge(db, a, am.decision, now);
    } else autoMergeDue(db.sql, n, now);
  }
}

/** The stored auto-merge (pulls/automerge.ts AutoMerge as JSON): the keys read here. */
type AutoMergeKeys = {
  by: string;
  decision?: number | undefined;
  approvedHead?: string | undefined;
};

function autoMergeOfRaw(sql: SqlStorage, n: number): AutoMergeKeys | undefined {
  const raw =
    sql
      .exec<{ a: string | null }>(
        "SELECT auto_merge AS a FROM reviews WHERE id = ?",
        n,
      )
      .toArray()[0]?.a ?? null;
  return raw === null ? undefined : (JSON.parse(raw) as AutoMergeKeys);
}

/** Pull requests tracking `ref` (a branch push moved it): give each the new head. */
export function trackBranch(
  db: PullDb,
  a: Actor,
  ref: string,
  head: string,
  now: number,
): void {
  if (!ref.startsWith("refs/heads/") || head === ZERO_ID) return;
  const open = db.sql
    .exec<{ id: number }>(
      // Every one: at most MAX_TRACKING (opening and reopening refuse past it, issues/store.ts).
      "SELECT r.id FROM reviews r JOIN issues i ON i.number = r.id WHERE r.head_ref = ? AND r.head_repo IS NULL AND i.state = 'open'",
      ref,
    )
    .toArray();
  for (const { id } of open) newRevision(db, a, id, head, null, now);
}

/**
 * A fork's branch moved (pulls/forks.ts, after adopting its objects here): the pull request from
 * it gets the new head, attributed to the pusher. False when it is no longer open (nothing done).
 */
export function syncFork(
  db: PullDb,
  a: Actor,
  n: number,
  headRepo: string,
  head: string,
  now: number,
): boolean {
  const r = mustPull(db.sql, n);
  if (
    r.headRepo?.toLowerCase() !== headRepo.toLowerCase() ||
    r.headGone !== null
  )
    refuse(409, `#${n} is not a pull request from ${headRepo}`);
  if (r.state === "merged" || mustIssue(db.sql, n).state !== "open")
    return false;
  newRevision(db, a, n, head, null, now);
  return true;
}

/**
 * The fork `headRepo` that pull request `n` comes from was deleted: the pull request keeps its
 * head (refs/pull/<n>/head, already adopted here) and shows head.repo null; a repository made
 * later under the fork's name is not its head. Timeline: head_ref_deleted.
 */
export function forkGone(
  db: PullDb,
  a: Actor,
  n: number,
  headKey: string,
  now: number,
): boolean {
  const r = pullRow(db.sql, n);
  // By storage key: a fork made again under the deleted one's name has another.
  if (
    r === undefined ||
    r.headGone !== null ||
    r.headRepo === null ||
    r.headKey !== headKey
  )
    return false;
  db.sql.exec("UPDATE reviews SET head_gone = ? WHERE id = ?", now, n);
  const issue = mustIssue(db.sql, n);
  record(
    db,
    a,
    issue,
    "collab.head_repo_deleted",
    "deleted",
    { head_repo: r.headRepo },
    now,
    { timeline: false },
  );
  timeline(db, a, n, "head_ref_deleted", { head_repo: r.headRepo }, now);
  return true;
}

/** A refs/for push: update the author's live pull request for (target, topic), or open one. */
export function propose(
  db: PullDb,
  a: Actor,
  p: Omit<Open, "headRef" | "draft" | "body"> & {
    body: string | null;
    reason: "push" | "api";
  },
  now: number,
) {
  const existing =
    p.reason === "push"
      ? db.sql
          .exec<{ id: number }>(
            "SELECT id FROM reviews WHERE author = ? AND target = ? AND topic = ? AND state NOT IN ('merged', 'closed') AND head_ref IS NULL ORDER BY id DESC LIMIT 1",
            a.name,
            p.target,
            p.topic,
          )
          .toArray()[0]
      : undefined;
  if (existing !== undefined) {
    newRevision(db, a, existing.id, p.head, p.body, now);
    return { id: existing.id, created: false };
  }
  return {
    id: openPull(
      db,
      a,
      { ...p, body: p.body ?? "", headRef: null, draft: false },
      now,
    ),
    created: true,
  };
}

/**
 * Title, body, state (via the issue), base and draft. A new base is a new target for the same
 * head. Marking it a draft takes it out of auto-merge and the merge queue, which a draft can't
 * enter; marking it ready lets a merge it was waiting for go ahead (GitHub's
 * convertPullRequestToDraft and markPullRequestReadyForReview).
 */
export function updatePull(
  db: PullDb,
  a: Actor,
  n: number,
  patch: IssuePatch,
  base: string | null,
  now: number,
  draft?: boolean,
): void {
  const r = mustPull(db.sql, n);
  if (draft !== undefined && (draft ? 1 : 0) !== r.draft) {
    if (r.state === "merged" || r.state === "closed")
      refuse(422, "cannot change the draft state of a closed pull request");
    if (draft) {
      disableAutoMerge(
        db,
        a,
        n,
        "the pull request was converted to a draft",
        now,
      );
      dequeue(
        db,
        a,
        n,
        "MANUAL",
        now,
        "the pull request was converted to a draft",
      );
    }
    db.sql.exec(
      "UPDATE reviews SET draft = ?, updated_at = ?, dirty = dirty + 1 WHERE id = ?",
      draft ? 1 : 0,
      now,
      n,
    );
    // GitHub's names: the webhook's action, then the timeline's event.
    record(
      db,
      a,
      mustIssue(db.sql, n),
      "pull_request",
      draft ? "converted_to_draft" : "ready_for_review",
      {},
      now,
      { timeline: false },
    );
    timeline(
      db,
      a,
      n,
      draft ? "convert_to_draft" : "ready_for_review",
      {},
      now,
    );
    if (!draft) autoMergeDue(db.sql, n, now);
  }
  if (base !== null && base !== r.target) {
    if (r.state === "merged" || r.state === "closed")
      refuse(422, "cannot change the base of a closed pull request");
    const tip = db.cur(base);
    if (tip === ZERO_ID) refuse(422, "base branch does not exist");
    // Queued for the old base: it leaves that queue (which goes on without it).
    dequeue(db, a, n, "MANUAL", now, "the base branch changed", true);
    db.sql.exec(
      "UPDATE reviews SET target = ?, base = ?, updated_at = ?, dirty = dirty + 1 WHERE id = ?",
      base,
      tip,
      now,
      n,
    );
    record(
      db,
      a,
      mustIssue(db.sql, n),
      "pull_request",
      "edited",
      { changes: { base: { ref: { from: r.target } } } },
      now,
    );
    // Its mergeability against the new base, computed on write (pulls/mergeable.ts).
    retargeted(db.sql, a, n, now);
  }
  if (patch.state === "closed") {
    disableAutoMerge(db, a, n, "the pull request was closed", now);
    dequeue(db, a, n, "MANUAL", now, "the pull request was closed");
  }
  updateIssue(db, a, n, patch, now);
  if (base !== null) autoMergeDue(db.sql, n, now);
}

// ---- reviews (verdicts) ----

export type ReviewEvent = "APPROVE" | "REQUEST_CHANGES" | "COMMENT";
export type VerdictRow = {
  id: number;
  by: string;
  byKind: Kind;
  verdict: "approve" | "reject" | "comment";
  state: string;
  body: string;
  revision: number;
  commitId: string | null;
  at: number;
  /** Delegation: who delegated the decision this review answered (JSON logins). */
  delegatedBy: string | null;
  /** The reviewer's account id and, for a Bot, its owner's login (null on older rows). */
  byId: number | null;
  byOwner: string | null;
  byOwnerType: "User" | "Bot" | "Organization" | null;
  /** Its reviewer's judged reach choices for the summary, JSON (issues/reach.ts); null for none. */
  reach: string | null;
};
export const VERDICT_COLS =
  "id, by, by_kind AS byKind, verdict, state, body, revision, commit_id AS commitId, at, delegated_by AS delegatedBy, by_id AS byId, by_owner AS byOwner, by_owner_type AS byOwnerType, reach";

export function verdicts(
  sql: SqlStorage,
  n: number,
  page: number,
  perPage: number,
): { items: VerdictRow[]; total: number } {
  return {
    items: sql
      .exec<VerdictRow>(
        `SELECT ${VERDICT_COLS} FROM verdicts WHERE review = ? ORDER BY id LIMIT ? OFFSET ?`,
        n,
        perPage,
        (page - 1) * perPage,
      )
      .toArray(),
    total: sql
      .exec<{ n: number }>(
        "SELECT COUNT(*) AS n FROM verdicts WHERE review = ?",
        n,
      )
      .one().n,
  };
}

/**
 * Each reviewer's latest review that isn't a comment (GraphQL's latestReviews), oldest first, read
 * over all of them in SQL: at most MAX_REVIEWERS people approve or request changes (submitReview).
 */
export function latestVerdicts(sql: SqlStorage, n: number): VerdictRow[] {
  return sql
    .exec<VerdictRow>(
      `SELECT ${VERDICT_COLS} FROM verdicts WHERE id IN (
         SELECT max(id) FROM verdicts WHERE review = ? AND state != 'COMMENTED' GROUP BY by
       ) ORDER BY id LIMIT ?`,
      n,
      MAX_REVIEWERS,
    )
    .toArray();
}

/** Pull request `n`'s reviews by id (a timeline page's), in no particular order. */
export function verdictsByIds(
  sql: SqlStorage,
  n: number,
  ids: number[],
): VerdictRow[] {
  if (ids.length === 0) return [];
  return sql
    .exec<VerdictRow>(
      `SELECT ${VERDICT_COLS} FROM verdicts WHERE review = ? AND id IN (SELECT value FROM json_each(?))`,
      n,
      JSON.stringify(ids),
    )
    .toArray();
}

export function verdictById(
  sql: SqlStorage,
  n: number,
  id: number,
): VerdictRow | undefined {
  return sql
    .exec<VerdictRow>(
      `SELECT ${VERDICT_COLS} FROM verdicts WHERE review = ? AND id = ?`,
      n,
      id,
    )
    .toArray()[0];
}

export interface LineComment {
  body: string;
  path: string;
  line: number | null;
  side: "LEFT" | "RIGHT";
  startLine: number | null;
  startSide: "LEFT" | "RIGHT" | null;
  inReplyTo: number | null;
  commitId: string | null;
  /** GitHub's diff_hunk at commitId, from the engine; replies take their thread's. */
  diffHunk?: string | null;
  /** The id reserved for it while it was a pending review's (pulls/pending.ts). */
  id?: number | undefined;
  /** How each agent it mentions hears it, judged (issues/reach.ts). */
  reach?: Choices | undefined;
}

/**
 * Submit a review. APPROVE and REQUEST_CHANGES set the review state as verdicts always did
 * (the latest on the current revision decides); COMMENT leaves it. Line comments in the
 * review are stored with it.
 */
export function submitReview(
  db: PullDb,
  a: Actor,
  n: number,
  p: {
    event: ReviewEvent;
    body: string;
    commitId: string | null;
    comments: LineComment[];
    teams?: string[] | undefined;
    via?: { delegatedBy: string[] } | undefined;
    /** A pending review's reserved id (pulls/pending.ts submitPending). */
    id?: number | undefined;
    /** Its comments keep the commits they were written on (a draft may span pushes). */
    keepCommits?: boolean | undefined;
    /**
     * The head the review was written on, when not the current one (a pending review started
     * before a push): the verdict is recorded there, so the rule's stale-approval handling
     * decides whether it counts, as on GitHub.
     */
    at?: { commit: string; revision: number } | undefined;
    /** How each agent the summary or a line comment mentions hears it: judged for each text. */
    reach?: ReachAsk | undefined;
  },
  now: number,
): number {
  const r = mustPull(db.sql, n);
  const on = p.at ?? { commit: r.head, revision: r.revision };
  const summaryReach = judgeAsk(p.body, p.reach);
  // A verdict on an earlier head doesn't move the pull request's state or answer a decision.
  const current = on.revision === r.revision;
  // The author rule, by the same check deciding through /decisions uses (repo/decisions.ts
  // reviewCheck → canDecide): the author and the author's own Bots never approve or request changes.
  if (p.event !== "COMMENT") {
    const chk = reviewCheck(db.sql, n, actorDecider(a));
    if (!chk.ok)
      refuse(
        422,
        `you can't approve or request changes on this pull request: ${chk.reason}`,
      );
  }
  if (r.state === "merged") refuse(409, "pull request is merged");
  if (r.state === "closed") refuse(422, "pull request is closed");
  if (p.commitId !== null && p.commitId !== r.head)
    refuse(
      422,
      "commit_id is not the pull request's head; review the current head",
    );
  const verdict =
    p.event === "APPROVE"
      ? "approve"
      : p.event === "REQUEST_CHANGES"
        ? "reject"
        : "comment";
  const state =
    p.event === "APPROVE"
      ? "APPROVED"
      : p.event === "REQUEST_CHANGES"
        ? "CHANGES_REQUESTED"
        : "COMMENTED";
  // The gate reads every reviewer's latest verdict: a new reviewer past MAX_REVIEWERS is refused
  // here, rather than any verdict going unread there.
  if (verdict !== "comment") {
    const had = db.sql
      .exec<{ n: number; mine: number }>(
        "SELECT count(DISTINCT by) AS n, count(CASE WHEN by = ? THEN 1 END) AS mine FROM verdicts WHERE review = ? AND verdict IN ('approve', 'reject')",
        a.name,
        n,
      )
      .one();
    if (had.mine === 0 && had.n >= MAX_REVIEWERS)
      refuse(
        422,
        `at most ${MAX_REVIEWERS} people approve or request changes on one pull request; comment instead`,
      );
  }
  db.sql.exec(
    "INSERT INTO verdicts (id, review, by, by_kind, verdict, body, revision, at, state, commit_id, teams, reach) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    p.id ?? null,
    n,
    a.name,
    a.kind,
    verdict,
    p.body,
    on.revision,
    turnAt(db.sql, n, now),
    state,
    on.commit,
    // Every team: CODEOWNERS' team owners are matched against them (pulls/owners.ts).
    listJson(p.teams),
    storedReach(summaryReach),
  );
  const id = db.sql
    .exec<{ id: number }>("SELECT last_insert_rowid() AS id")
    .one().id;
  const byOwner = a.owner ?? null;
  db.sql.exec(
    "UPDATE verdicts SET by_id = ?, by_owner = ?, by_owner_id = ?, by_owner_type = ?, delegated_by = ?, by_chain = ? WHERE id = ?",
    a.id ?? null,
    byOwner,
    byOwner === null ? null : (a.ownerId ?? null),
    byOwner === null ? null : (a.ownerType ?? null),
    listJson(p.via?.delegatedBy),
    listJson(a.chain?.map((l) => l.id)),
    id,
  );
  db.sql.exec(
    "DELETE FROM pull_reviewers WHERE pull = ? AND login = ?",
    n,
    a.name,
  );
  // A review submitted directly answers the reviewer's open review decision too.
  if (verdict !== "comment" && p.via === undefined && current)
    settleBy(
      decisionDbOf(db),
      a,
      "review",
      n,
      a.name,
      verdict === "approve" ? "approved" : "feedback",
      now,
    );
  for (const c of p.comments)
    lineComment(
      db,
      a,
      r,
      {
        ...c,
        commitId: p.keepCommits === true ? (c.commitId ?? r.head) : r.head,
        reach: judgeAsk(c.body, p.reach),
      },
      id,
      now,
    );
  if (verdict !== "comment" && current) {
    db.sql.exec(
      "UPDATE reviews SET state = ?, updated_at = ?, dirty = dirty + 1 WHERE id = ?",
      verdict === "approve" ? "approved" : "rejected",
      now,
      n,
    );
  } else
    db.sql.exec(
      "UPDATE reviews SET updated_at = ?, dirty = dirty + 1 WHERE id = ?",
      now,
      n,
    );
  db.sql.exec("UPDATE issues SET updated_at = ? WHERE number = ?", now, n);
  record(
    db,
    a,
    mustIssue(db.sql, n),
    "pull_request_review",
    "submitted",
    { review_id: id, state, commit_id: r.head, body: p.body },
    now,
    {
      text: p.body,
      reason: "comment",
      reach: summaryReach,
    },
  );
  autoMergeDue(db.sql, n, now);
  return id;
}

export function editReview(
  db: PullDb,
  a: Actor,
  n: number,
  id: number,
  body: string,
  now: number,
): void {
  const v = verdictById(db.sql, n, id) ?? refuse(404, "review not found");
  if (v.by !== a.name) refuse(403, "only the review's author can edit it");
  db.sql.exec("UPDATE verdicts SET body = ? WHERE id = ?", body, id);
  record(
    db,
    a,
    mustIssue(db.sql, n),
    "pull_request_review",
    "edited",
    { review_id: id, changes: { body: { from: v.body } } },
    now,
    { timeline: false },
  );
}

/** Dismiss a review (maintainers): it stops counting; the state goes back to open if it decided it. */
export function dismissReview(
  db: PullDb,
  a: Actor,
  n: number,
  id: number,
  message: string,
  now: number,
): void {
  const r = mustPull(db.sql, n);
  const v = verdictById(db.sql, n, id) ?? refuse(404, "review not found");
  if (v.state !== "APPROVED" && v.state !== "CHANGES_REQUESTED")
    refuse(422, "only approvals and change requests can be dismissed");
  db.sql.exec("UPDATE verdicts SET state = 'DISMISSED' WHERE id = ?", id);
  if (r.state === "approved" || r.state === "rejected") {
    const last = db.sql
      .exec<{ verdict: string }>(
        "SELECT verdict FROM verdicts WHERE review = ? AND revision = ? AND state IN ('APPROVED', 'CHANGES_REQUESTED') ORDER BY id DESC LIMIT 1",
        n,
        r.revision,
      )
      .toArray()[0];
    const next =
      last === undefined
        ? "open"
        : last.verdict === "approve"
          ? "approved"
          : "rejected";
    db.sql.exec(
      "UPDATE reviews SET state = ?, updated_at = ?, dirty = dirty + 1 WHERE id = ?",
      next,
      now,
      n,
    );
  }
  record(
    db,
    a,
    mustIssue(db.sql, n),
    "pull_request_review",
    "dismissed",
    { review_id: id, message },
    now,
  );
  autoMergeDue(db.sql, n, now);
}

// ---- comments ----

/** A review comment on a line (or a file, with no line), or a reply to one. */
export function lineComment(
  db: PullDb,
  a: Actor,
  r: PullRow,
  c: LineComment,
  review: number | null,
  now: number,
): number {
  let { path, line, side, startLine, startSide, commitId } = c;
  let diffHunk = c.diffHunk ?? null;
  if (c.inReplyTo !== null) {
    // Replies take the thread's anchor; replying to a reply joins the thread's root.
    const parent = commentById(db.sql, c.inReplyTo);
    if (parent === undefined || parent.issue !== r.id || parent.path === null)
      return refuse(404, "comment to reply to not found");
    const root = parent.inReplyTo ?? parent.id;
    const top =
      root === parent.id ? parent : (commentById(db.sql, root) ?? parent);
    // The root of a review thread is a review comment: it has a path.
    if (top.path === null) return refuse(404, "comment to reply to not found");
    ({ path, line, startLine } = {
      path: top.path,
      line: top.line,
      startLine: top.startLine,
    });
    side = top.side ?? "RIGHT";
    startSide = top.startSide;
    commitId = top.commitId;
    diffHunk = top.diffHunk;
    c = { ...c, inReplyTo: root };
  }
  if (startLine !== null && line !== null && startLine > line)
    refuse(422, "start_line must be before line");
  const commit = commitId ?? r.head;
  const revision =
    db.sql
      .exec<{ revision: number }>(
        "SELECT revision FROM revisions WHERE review = ? AND head = ? ORDER BY revision DESC LIMIT 1",
        r.id,
        commit,
      )
      .toArray()[0]?.revision ??
    refuse(422, "commit_id is not a head of this pull request");
  db.sql.exec(
    `INSERT INTO comments (id, review, author, author_kind, author_id, author_owner, author_owner_type, body, path, line, revision, at, side, start_line, start_side, commit_id, original_commit_id,
       original_line, original_start_line, in_reply_to, pull_review, diff_hunk, reach) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    c.id ?? null,
    r.id,
    a.name,
    a.kind,
    ...authorCols(a),
    c.body,
    path,
    line,
    revision,
    turnAt(db.sql, r.id, now),
    side,
    startLine,
    startLine === null ? null : (startSide ?? side),
    commit,
    commit,
    line,
    startLine,
    c.inReplyTo,
    review,
    diffHunk,
    storedReach(c.reach ?? {}),
  );
  const id = db.sql
    .exec<{ id: number }>("SELECT last_insert_rowid() AS id")
    .one().id;
  db.sql.exec(
    "UPDATE reviews SET updated_at = ?, dirty = dirty + 1 WHERE id = ?",
    now,
    r.id,
  );
  db.sql.exec("UPDATE issues SET updated_at = ? WHERE number = ?", now, r.id);
  record(
    db,
    a,
    mustIssue(db.sql, r.id),
    "pull_request_review_comment",
    "created",
    { comment: id, path, line, in_reply_to: c.inReplyTo, body: c.body },
    now,
    {
      timeline: false,
      text: c.body,
      reason: "comment",
      reach: c.reach,
    },
  );
  return id;
}

/** Review comments of pull request `n` by id, in one read (suggestions are applied in batches). */
export function lineCommentsById(
  sql: SqlStorage,
  n: number,
  ids: number[],
): CommentData[] {
  if (ids.length === 0) return [];
  return commentRows(
    sql,
    `review = ? AND path IS NOT NULL AND id IN (${ids.map(() => "?").join(", ")})`,
    [n, ...ids],
    ids.length,
    0,
  );
}

/**
 * Suggestions applied (collab-engine): the engine made one commit `new` on the head `old`. A
 * branch pull request moves its head branch by CAS, attributed to the applier, and follows it
 * (trackBranch: a new revision); a refs/for one gets the new revision directly. Either way
 * approvals of the old head are dismissed: re-review.
 */
export function applySuggestions(
  db: PullDb,
  a: Actor,
  n: number,
  s: { old: string; new: string; comments: number[] },
  now: number,
): number {
  const r = mustPull(db.sql, n);
  const i = mustIssue(db.sql, n);
  if (r.state === "merged" || i.state === "closed")
    refuse(422, "pull request is closed");
  if (i.locked === 1) refuse(403, "pull request is locked");
  const moved = () =>
    refuse(409, "Head branch was modified. Review and try again.");
  if (r.head !== s.old) moved();
  if (r.headRepo !== null)
    refuse(
      422,
      "the head branch is in a fork; apply the suggestion there and push",
    );
  if (r.headRef !== null) {
    if (db.cur(r.headRef) !== s.old) moved();
    db.apply(
      a,
      // The suggestion's commit is on the head: a fast-forward.
      { ref: r.headRef, old: s.old, new: s.new, forced: false },
      "suggestion",
      now,
    );
    if (mustPull(db.sql, n).head !== s.new)
      newRevision(db, a, n, s.new, null, now);
  } else {
    newRevision(db, a, n, s.new, null, now);
  }
  return mustPull(db.sql, n).revision;
}

export function addLineComment(
  db: PullDb,
  a: Actor,
  n: number,
  c: LineComment,
  now: number,
  /** How each agent it mentions hears it (issues/reach.ts), judged here against its text. */
  reach?: ReachAsk,
): number {
  const r = mustPull(db.sql, n);
  if (mustIssue(db.sql, n).locked === 1) refuse(403, "pull request is locked");
  return lineComment(
    db,
    a,
    r,
    { ...c, reach: judgeAsk(c.body, reach) },
    null,
    now,
  );
}

export function reviewComments(
  sql: SqlStorage,
  n: number | null,
  review: number | null,
  page: number,
  perPage: number,
): { items: CommentData[]; total: number } {
  const where = ["path IS NOT NULL"];
  const args: number[] = [];
  if (n !== null) {
    where.push("review = ?");
    args.push(n);
  }
  if (review !== null) {
    where.push("pull_review = ?");
    args.push(review);
  }
  const w = where.join(" AND ");
  return {
    items: commentRows(sql, w, args, perPage, (page - 1) * perPage),
    total: sql
      .exec<{ n: number }>(
        `SELECT COUNT(*) AS n FROM comments WHERE ${w}`,
        ...args,
      )
      .one().n,
  };
}

// ---- merge ----

export type MergeMethod =
  | "fast-forward"
  | "merge"
  | "squash"
  | "rebase"
  | "up-to-date";

/**
 * Move the target from `old` to `merged` (CAS), attributed to the merger, and close the pull
 * request as merged. `requireApproval`: the reviews rule (state approved at this head).
 */
export function mergePull(
  db: PullDb,
  a: Actor,
  n: number,
  m: {
    head: string;
    old: string;
    merged: string;
    method: MergeMethod;
    requireApproval: boolean;
    who?: Who | undefined;
    methods?: Methods | null | undefined;
    /** The base is the default branch: watched paths and "Fixes #n" act on the merge. */
    intoDefault: boolean;
  },
  now: number,
): {
  error: "stale" | "not approved" | "changed" | "blocked" | null;
  review: ReviewRow | undefined;
  blockers?: Blocker[];
} {
  const r = review(db.sql, n);
  if (r === undefined || r.state === "merged" || r.state === "closed")
    return { error: "not approved", review: r };
  if (m.requireApproval && r.state !== "approved")
    return { error: "not approved", review: r };
  if (r.head !== m.head)
    return { error: m.requireApproval ? "not approved" : "changed", review: r };
  if (db.cur(r.target) !== m.old) return { error: "stale", review: r };
  // The base's protection rule, evaluated again inside the transaction that moves it.
  if (m.who !== undefined) {
    const g = gate(
      db.sql,
      n,
      m.who,
      m.old === ZERO_ID ? null : m.old,
      m.methods ?? null,
    );
    if (g !== undefined && g.pattern !== null && g.blockers.length > 0)
      return { error: "blocked", review: r, blockers: g.blockers };
    // An auto-merge a merge decision turned on merges only while that approval holds for this
    // head on the current base (a retarget since it was queued re-decides; canDecide).
    const am = m.who.auto === true ? autoMergeOfRaw(db.sql, n) : undefined;
    if (
      am?.decision !== undefined &&
      !mergeDecisionHolds(db.sql, am.decision, r.head)
    )
      return {
        error: "blocked",
        review: r,
        blockers: [
          {
            rule: "required_pull_request_reviews",
            reason: "decision no longer holds",
            hint: "the merge decision's approval doesn't hold for this head and base: ask again",
            scope: "pull",
          },
        ],
      };
  }
  // Merged outside its queue (an admin's bypass): it leaves the queue. The queue's own landing
  // removes the entry before it gets here.
  dequeue(
    db,
    a,
    n,
    "ALREADY_MERGED",
    now,
    "merged outside the merge queue",
    true,
  );
  if (m.merged !== m.old)
    db.apply(
      a,
      // The merge is built on the base's tip: a fast-forward, nothing to keep.
      { ref: r.target, old: m.old, new: m.merged, forced: false },
      "merge",
      now,
    );
  db.sql.exec(
    "UPDATE reviews SET state = 'merged', merged_oid = ?, merged_by = ?, merge_method = ?, updated_at = ?, auto_merge = NULL, auto_merge_due = NULL, dirty = dirty + 1 WHERE id = ?",
    m.merged,
    a.name,
    m.method,
    now,
    n,
  );
  db.sql.exec(
    "UPDATE issues SET state = 'closed', closed_at = ?, closed_by = ?, closed_by_kind = ?, updated_at = ?, closed_by_id = ?, closed_by_owner = ?, closed_by_owner_type = ? WHERE number = ?",
    now,
    a.name,
    a.kind,
    now,
    ...authorCols(a),
    n,
  );
  // Merged: a watched path it changed reaches every agent with open work, when it lands on the
  // default branch; then it is no longer active work, and its overlap rows go (overlap/store.ts).
  if (m.merged !== m.old && m.intoDefault)
    watchMerge(db.sql, a, n, r.target, m.old, m.merged, now);
  // And to the watches on its base (watches/store.ts), from the same rows.
  if (m.merged !== m.old)
    pendMerge(
      db.sql,
      a,
      n,
      r.target,
      m.intoDefault === true ? r.target : null,
      m.old,
      m.merged,
      now,
    );
  forgetPull(db.sql, n);
  withdrawReview(db, a, n, null, now);
  // GitHub's timeline shows `merged` and then `closed`; the event stream gets the one pull_request.closed{merged:true}.
  timeline(
    db,
    a,
    n,
    "merged",
    { merge_commit_sha: m.merged, merge_method: m.method },
    now,
  );
  record(
    db,
    a,
    mustIssue(db.sql, n),
    "pull_request",
    "closed",
    { merged: true, merge_commit_sha: m.merged, merge_method: m.method },
    now,
    {
      reason: "state_change",
    },
  );
  // "Fixes #n" in its description closes those issues when it lands on the default branch.
  if (m.intoDefault) closeFromPull(db, a, mustIssue(db.sql, n), m.merged, now);
  return { error: null, review: review(db.sql, n) };
}

/** What handBack did to one item (the retiring agent's Account DO counts it for its notice). */
export type HandedBack = {
  assigned: boolean;
  reviewer: boolean;
  authored: boolean;
  autoMerge: boolean;
  unreached: boolean;
  /** `to` wasn't assigned: the item already has GitHub's 10 assignees. */
  full: boolean;
};

/**
 * Retiring an agent hands its open work to its creator (program agents-tree.md "Retiring hands
 * back"; POST /users/:agent/retire), one item per call, in the caller's transaction:
 * - an assignment moves from `from` to `to`;
 * - a review request moves from `from` to `to` (its review decision with it: requestReviewers);
 * - a pull request `from` authored keeps its author (that's history) and gains `to` as assignee;
 * - auto-merge `from` enabled is turned off: it merges as its enabler, and nobody is to merge on
 *   someone else's authority. An entry already in a merge queue lands under the queue's name and
 *   is left alone.
 * The events carry `handed_from`; `to` hears of each even when it's the one retiring `from`.
 * Closed items and roles `to` already holds are skipped, so a retried page changes nothing twice.
 * `reach` is what `to` may do here (Repo.handBack): an assignment needs read, a review request
 * write. Short of it, `from` still goes, nobody is added, and `unreached` says so.
 */
export function handBack(
  db: PullDb,
  a: Actor,
  n: number,
  from: { login: string; kind: Kind },
  to: { login: string; kind: Kind },
  now: number,
  reach: { read: boolean; write: boolean },
): HandedBack {
  const out: HandedBack = {
    assigned: false,
    reviewer: false,
    authored: false,
    autoMerge: false,
    unreached: false,
    full: false,
  };
  const issue = mustIssue(db.sql, n);
  if (issue.state !== "open") return out;
  const lc = (x: string) => x.toLowerCase();
  const ctx = { extra: { handed_from: from.login }, self: to.login };
  const assignees = db.sql
    .exec<{ login: string; kind: Kind }>(
      "SELECT login, kind FROM issue_assignees WHERE issue = ?",
      n,
    )
    .toArray();
  const holds = (login: string) =>
    assignees.some((x) => lc(x.login) === lc(login));
  const was = assignees.find((x) => lc(x.login) === lc(from.login));
  if (was !== undefined) {
    assignIssue(db, a, n, [was], "remove", now, ctx);
    out.assigned = true;
  }
  const r = issue.pull === 1 ? pullRow(db.sql, n) : undefined;
  const authored = r !== undefined && lc(issue.author) === lc(from.login);
  // GitHub's cap of 10 assignees: a full list keeps its people, and `full` says `to` wasn't added
  // (the retirement's notice counts them).
  if ((was !== undefined || authored) && !holds(to.login)) {
    if (assignees.length - (was === undefined ? 0 : 1) >= 10) out.full = true;
    else if (reach.read) assignIssue(db, a, n, [to], "add", now, ctx);
    else out.unreached = true;
  }
  out.authored = authored;
  if (r === undefined || r.state === "merged" || r.state === "closed")
    return out;
  const req = db.sql
    .exec<{ login: string; kind: Kind }>(
      "SELECT login, kind FROM pull_reviewers WHERE pull = ? AND lower(login) = ? AND kind != 'team'",
      n,
      lc(from.login),
    )
    .toArray()[0];
  if (req !== undefined) {
    requestReviewers(db, a, n, [req], true, now, ctx);
    // The author is never requested; nor is someone already requested.
    const already =
      db.sql
        .exec(
          "SELECT 1 FROM pull_reviewers WHERE pull = ? AND lower(login) = ?",
          n,
          lc(to.login),
        )
        .toArray().length > 0;
    if (lc(r.author) !== lc(to.login) && !already) {
      if (reach.write) requestReviewers(db, a, n, [to], false, now, ctx);
      else out.unreached = true;
    }
    out.reviewer = true;
  }
  const am = autoMergeOfRaw(db.sql, n);
  if (
    am !== undefined &&
    lc(am.by) === lc(from.login) &&
    entryOf(db.sql, n) === undefined
  )
    out.autoMerge = disableAutoMerge(db, a, n, "enabler retired", now, {
      handed_from: from.login,
    });
  return out;
}
