// The pulls aspect's tables (migrations/pulls). Only this module writes them. Every cursor is
// read, so no RETURNING is left unread to break the next transaction. Tables hold no repo_id: the
// Domain is the repository, so reads fill `repoId` from the caller.
//
// Pending reviews and their comments live in their own tables and are read only by the functions
// named `pending…`, which take their author: nothing else (lists, counts, threads, the merge gate,
// events) can show a draft to anyone else.
import { isBuiltinBot } from "@githost/directory/read";
import * as ActsSql from "../acts/acts-sql.ts";
import * as Acts from "../acts/acts.ts";
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/pulls/0001-pulls.sql";
import migration0002 from "../../migrations/pulls/0002-sweep.sql";
import migration0003 from "../../migrations/pulls/0003-review-delegated.sql";
import migration0004 from "../../migrations/pulls/0004-thread-roots.sql";
import migration0005 from "../../migrations/pulls/0005-reach.sql";
import migration0006 from "../../migrations/pulls/0006-verdicts.sql";
import migration0007 from "../../migrations/pulls/0007-thread-count.sql";
import migration0008 from "../../migrations/pulls/0008-proposals.sql";
import migration0009 from "../../migrations/pulls/0009-review-comments-review.sql";
import migration0010 from "../../migrations/pulls/0010-counts-unknown.sql";
import migration0011 from "../../migrations/pulls/0011-code-oid.sql";
import migration0012 from "../../migrations/pulls/0012-merged-into.sql";
import migration0013 from "../../migrations/pulls/0013-let-go.sql";
import migration0014 from "../../migrations/pulls/0014-head-kept.sql";
import migration0015 from "../../migrations/pulls/0015-base-oid.sql";
import migration0016 from "../../migrations/pulls/0016-roots-log.sql";
import via0001 from "../../migrations/review-via/0001-via.sql";
import * as ForksSql from "../forks/forks-sql.ts";
import * as IssuesReach from "../issues/issues-reach.ts";
import type * as Issues from "../issues/issues.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Reach from "../tenant/reach/reach.ts";
import * as Pulls from "./pulls.ts";
import * as ProvenanceSql from "../provenance/provenance-sql.ts";

const pullsMigrations: readonly Migration[] = [
  { aspect: "pulls", version: 1, name: "pulls", sql: migration0001 },
  { aspect: "pulls", version: 2, name: "sweep", sql: migration0002 },
  { aspect: "pulls", version: 3, name: "review-delegated", sql: migration0003 },
  { aspect: "pulls", version: 4, name: "thread-roots", sql: migration0004 },
  { aspect: "pulls", version: 5, name: "reach", sql: migration0005 },
  { aspect: "pulls", version: 6, name: "verdicts", sql: migration0006 },
  { aspect: "pulls", version: 7, name: "thread-count", sql: migration0007 },
  { aspect: "pulls", version: 8, name: "proposals", sql: migration0008 },
  {
    aspect: "pulls",
    version: 9,
    name: "review-comments-review",
    sql: migration0009,
  },
  { aspect: "pulls", version: 10, name: "counts-unknown", sql: migration0010 },
  { aspect: "pulls", version: 11, name: "code-oid", sql: migration0011 },
  { aspect: "pulls", version: 12, name: "merged-into", sql: migration0012 },
  { aspect: "pulls", version: 13, name: "let-go", sql: migration0013 },
  { aspect: "pulls", version: 14, name: "head-kept", sql: migration0014 },
  { aspect: "pulls", version: 15, name: "base-oid", sql: migration0015 },
  { aspect: "pulls", version: 16, name: "roots-log", sql: migration0016 },
  // Columns of reviews and review_comments: an aspect of its own, after the tables it adds to.
  { aspect: "review-via", version: 1, name: "via", sql: via0001 },
];

/** The aspect's versions table (@githost/lib/versions). */
const VERSIONS_TABLE = "pulls_versions";

// ---- rows ----

type PullRow = {
  readonly number: number;
  readonly headRef: string;
  readonly headOid: string;
  readonly headRepoId: number;
  readonly headGoneAt: number | null;
  /** When a deleted fork's head came to be stored here (markHeadKept). */
  readonly headKeptAt: number | null;
  readonly baseRef: string;
  readonly baseOid: string;
  readonly draft: number;
  readonly maintainerCanModify: number;
  readonly revision: number;
  readonly decision: string;
  readonly mergedAt: number | null;
  readonly mergedById: number | null;
  readonly mergedByOwnerId: number | null;
  readonly mergedOid: string | null;
  readonly mergeMethod: string | null;
  readonly factsHead: string | null;
  readonly mergeable: string;
  readonly rebaseable: number | null;
  readonly commits: number | null;
  readonly additions: number | null;
  readonly deletions: number | null;
  readonly changedFiles: number | null;
  readonly waitingOn: string;
  readonly version: number;
  /** A proposal's topic (a refs/for push opened it; head_ref is ''); null for a branch's pull. */
  readonly topic: string | null;
  /** The act that opened it (acts). */
  readonly act: Acts.Id;
};

const PULL_COLUMNS =
  "p.number, p.head_ref AS headRef, p.head_oid AS headOid, p.head_repo_id AS headRepoId, " +
  "p.head_gone_at AS headGoneAt, p.head_kept_at AS headKeptAt, p.base_ref AS baseRef, p.base_oid AS baseOid, p.draft, " +
  "p.maintainer_can_modify AS maintainerCanModify, p.revision, p.decision, p.merged_at AS mergedAt, " +
  "p.merged_by_id AS mergedById, p.merged_by_owner_id AS mergedByOwnerId, p.merged_oid AS mergedOid, " +
  "p.merge_method AS mergeMethod, p.facts_head AS factsHead, p.mergeable, p.rebaseable, p.commits, " +
  "p.additions, p.deletions, p.changed_files AS changedFiles, p.waiting_on AS waitingOn, p.version, p.topic, " +
  "p.act";

type ReviewRow = {
  readonly reviewId: number;
  readonly number: number;
  readonly authorId: number;
  readonly authorOwnerId: number | null;
  readonly authorVia: string | null;
  readonly authorViaApp: number | null;
  readonly authorRelation: string;
  readonly state: string;
  readonly body: string;
  readonly revision: number;
  readonly commitOid: string;
  readonly teams: string;
  readonly delegatedBy: string;
  readonly submittedAt: number;
  readonly version: number;
  readonly reach: string | null;
};

const REVIEW_COLUMNS =
  "review_id AS reviewId, number, author_id AS authorId, author_owner_id AS authorOwnerId, " +
  "author_via AS authorVia, author_via_app AS authorViaApp, author_relation AS authorRelation, state, body, revision, commit_oid AS commitOid, teams, " +
  "delegated_by AS delegatedBy, submitted_at AS submittedAt, version, reach";

type ReviewCommentRow = {
  readonly commentId: number;
  readonly number: number;
  readonly reviewId: number | null;
  readonly authorId: number;
  readonly authorOwnerId: number | null;
  readonly authorVia: string | null;
  readonly authorViaApp: number | null;
  readonly authorRelation: string;
  readonly body: string;
  readonly path: string;
  readonly line: number | null;
  readonly side: string;
  readonly startLine: number | null;
  readonly startSide: string | null;
  readonly commitOid: string;
  /** The pull's head, where it holds the code of `commitOid` (only issue commits apart); else null. */
  readonly headNow: string | null;
  readonly originalCommitOid: string;
  readonly originalLine: number;
  readonly originalStartLine: number | null;
  readonly diffHunk: string;
  readonly inReplyTo: number | null;
  readonly createdAt: number;
  readonly updatedAt: number | null;
  readonly deletedAt: number | null;
  readonly version: number;
  readonly reach: string | null;
  readonly threadResolved: number | null;
};

const COMMENT_COLUMNS =
  "comment_id AS commentId, number, review_id AS reviewId, author_id AS authorId, " +
  "author_owner_id AS authorOwnerId, author_via AS authorVia, author_via_app AS authorViaApp, author_relation AS authorRelation, body, path, line, side, " +
  "start_line AS startLine, start_side AS startSide, commit_oid AS commitOid, " +
  "(SELECT p.head_oid FROM pulls p WHERE p.number = review_comments.number AND p.code_oid = " +
  ProvenanceSql.codeSql("review_comments.commit_oid") +
  ") AS headNow, " +
  "original_commit_oid AS originalCommitOid, original_line AS originalLine, " +
  "original_start_line AS originalStartLine, diff_hunk AS diffHunk, in_reply_to AS inReplyTo, " +
  "created_at AS createdAt, updated_at AS updatedAt, deleted_at AS deletedAt, version, reach, " +
  "(SELECT t.resolved_at IS NOT NULL FROM review_threads t " +
  "WHERE t.root_id = COALESCE(review_comments.root_id, review_comments.comment_id)) AS threadResolved";

type PendingReviewRow = {
  readonly reviewId: number;
  readonly number: number;
  readonly authorId: number;
  readonly authorOwnerId: number | null;
  readonly body: string;
  readonly commitOid: string;
  readonly createdAt: number;
  readonly updatedAt: number;
};

type PendingCommentRow = {
  readonly commentId: number;
  readonly reviewId: number;
  readonly body: string;
  readonly path: string;
  readonly line: number;
  readonly side: string;
  readonly startLine: number | null;
  readonly startSide: string | null;
  readonly commitOid: string;
  readonly inReplyTo: number | null;
  readonly diffHunk: string;
};

// ---- conversions ----

const METHODS: readonly Pulls.MergeMethod[] = ["merge", "squash", "rebase"];
const MERGEABLE: readonly Pulls.Mergeable[] = [
  "clean",
  "conflicting",
  "unknown",
];
const REVIEW_STATES: readonly Pulls.ReviewState[] = [
  "PENDING",
  "COMMENTED",
  "APPROVED",
  "CHANGES_REQUESTED",
  "DISMISSED",
];
const RELATIONS: readonly Issues.AuthorRelation[] = [
  "owner",
  "member",
  "collaborator",
  "contributor",
  "first-time",
  "none",
];
const WAITING_KINDS: readonly Pulls.WaitingOn["kind"][] = [
  "author",
  "reviewers",
  "merger",
  "nobody",
];

function oneOf<T extends string>(
  values: readonly T[],
  v: string | null,
  fallback: T,
): T {
  return values.find((x) => x === v) ?? fallback;
}

function side(v: string | null): Pulls.DiffSide {
  return v === "LEFT" ? "LEFT" : "RIGHT";
}

function sideOrNull(v: string | null): Pulls.DiffSide | null {
  return v === null ? null : side(v);
}

function actorOf(
  id: number,
  ownerId: number | null,
  via: string | null = null,
  viaApp: number | null = null,
): Repo.Actor {
  return via === null || viaApp === null
    ? { accountId: id, ownerId }
    : { accountId: id, ownerId, via, viaApp };
}

function numbersIn(json: string): number[] {
  const parsed: unknown = JSON.parse(json);
  return Array.isArray(parsed)
    ? parsed.filter((x): x is number => typeof x === "number")
    : [];
}

/** The stored waiting-on: written by updatePull from a typed WaitingOn. */
function waitingOnOf(json: string): Pulls.WaitingOn {
  const parsed: unknown = JSON.parse(json);
  if (typeof parsed !== "object" || parsed === null)
    return { kind: "reviewers", accounts: [] };
  const kind: unknown = Reflect.get(parsed, "kind");
  const accounts: unknown = Reflect.get(parsed, "accounts");
  return {
    kind: oneOf(
      WAITING_KINDS,
      typeof kind === "string" ? kind : null,
      "reviewers",
    ),
    accounts: Array.isArray(accounts)
      ? accounts.filter((x): x is number => typeof x === "number")
      : [],
  };
}

function fromReviewRow(repoId: number, row: ReviewRow): Pulls.ReviewVal {
  return {
    repoId,
    reviewId: row.reviewId,
    pull: row.number,
    author: actorOf(
      row.authorId,
      row.authorOwnerId,
      row.authorVia,
      row.authorViaApp,
    ),
    authorRelation: oneOf(RELATIONS, row.authorRelation, "none"),
    state: oneOf(REVIEW_STATES, row.state, "COMMENTED"),
    body: row.body,
    commitOid: row.commitOid,
    revision: row.revision > 0 ? row.revision : null,
    submittedAt: row.submittedAt,
    delegatedBy: numbersIn(row.delegatedBy),
    version: String(row.version),
    ...reachField(row.reach),
  };
}

/** A review's or comment's `reach`: present only when it asked an agent to look now. */
function reachField(stored: string | null): {
  readonly reach?: readonly Issues.ReachMark[];
} {
  const reach = IssuesReach.marksOf(stored);
  return reach.length === 0 ? {} : { reach };
}

function fromCommentRow(
  sql: SqlStorage,
  repoId: number,
  row: ReviewCommentRow,
): Pulls.ReviewCommentVal {
  return {
    repoId,
    commentId: row.commentId,
    pull: row.number,
    reviewId: row.reviewId,
    author: actorOf(
      row.authorId,
      row.authorOwnerId,
      row.authorVia,
      row.authorViaApp,
    ),
    authorRelation: oneOf(RELATIONS, row.authorRelation, "none"),
    body: row.body,
    path: row.path,
    line: row.line,
    side: side(row.side),
    startLine: row.startLine,
    startSide: sideOrNull(row.startSide),
    // The latest commit its line applies to (GitHub's commit_id): a comment on an issue since moved
    // the head and not the line. One whose line a push outdated stays where it was.
    commitOid:
      row.line === null ? row.commitOid : (row.headNow ?? row.commitOid),
    originalCommitOid: row.originalCommitOid,
    originalLine: row.originalLine,
    originalStartLine: row.originalStartLine,
    diffHunk: row.diffHunk,
    inReplyTo: row.inReplyTo,
    threadResolved: row.threadResolved === 1,
    reactions: IssuesSql.selectReactionCounts(
      sql,
      "review-comment",
      row.commentId,
    ),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    version: String(row.version),
    ...reachField(row.reach),
  };
}

// ---- ids ----

/** The next id in a sequence a table shares with its pending twin. */
function nextId(sql: SqlStorage, name: "review" | "review-comment"): number {
  return sql
    .exec<{ id: number }>(
      "UPDATE pull_sequences SET last = last + 1 WHERE name = ? RETURNING last AS id",
      name,
    )
    .one().id;
}

// ---- pulls ----

/** What a new pull row holds; its number comes from IssuesSql.allocateNumber with its issue part. */
type PullInsert = {
  readonly number: number;
  readonly head: Pulls.Branch;
  readonly base: Pulls.Branch;
  readonly draft: boolean;
  readonly maintainerCanModify: boolean;
  readonly waitingOn: Pulls.WaitingOn;
  /** The act that opens it. */
  readonly act: Acts.Def;
  /** A proposal's topic (its head ref is ''); null for a branch's pull. */
  readonly topic: string | null;
};

function insertPull(sql: SqlStorage, pull: PullInsert): void {
  sql
    .exec(
      "INSERT INTO pulls (number, head_ref, head_oid, code_oid, head_repo_id, base_ref, base_oid, draft, " +
        "maintainer_can_modify, waiting_on, act, topic) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING number",
      pull.number,
      pull.head.ref,
      pull.head.oid,
      ProvenanceSql.codeOf(sql, pull.head.oid),
      pull.head.repoId,
      pull.base.ref,
      pull.base.oid,
      pull.draft ? 1 : 0,
      pull.maintainerCanModify ? 1 : 0,
      JSON.stringify(pull.waitingOn),
      ActsSql.put(sql, pull.act),
      pull.topic,
    )
    .toArray();
}

/**
 * The newest open proposal `authorId` made to `baseRef` with `topic`: the one a push to refs/for
 * updates (main's propose). One indexed read.
 */
function selectOpenProposal(
  sql: SqlStorage,
  authorId: number,
  baseRef: string,
  topic: string,
): number | undefined {
  return sql
    .exec<{ number: number }>(
      "SELECT p.number FROM pulls p JOIN issues i ON i.number = p.number " +
        "WHERE p.base_ref = ? AND p.topic = ? AND i.author_id = ? AND i.state = 'open' " +
        "AND p.merged_at IS NULL ORDER BY p.number DESC LIMIT 1",
      baseRef,
      topic,
      authorId,
    )
    .toArray()[0]?.number;
}

/** The act that opened pull `number`; nobody's for no such pull. */
function selectAct(sql: SqlStorage, number: number): Acts.Id {
  return (
    sql
      .exec<{ act: number }>("SELECT act FROM pulls WHERE number = ?", number)
      .toArray()[0]?.act ?? Acts.NOBODY
  );
}

type PullRowKey = { readonly number: number };

/** The fields of the pull row a write may change; each undefined one is left alone. */
type PullUpdate = PullRowKey & {
  readonly headOid?: Repo.Oid | undefined;
  readonly headGoneAt?: Repo.Millis | null | undefined;
  readonly base?: Pulls.Branch | undefined;
  readonly draft?: boolean | undefined;
  readonly maintainerCanModify?: boolean | undefined;
  readonly revision?: number | undefined;
  readonly decision?: "none" | "approved" | "changes_requested" | undefined;
  readonly merged?: Pulls.Merged | undefined;
  readonly facts?: Pulls.Facts | undefined;
  readonly waitingOn?: Pulls.WaitingOn | undefined;
};

/** Change the pull row; bumps its version. */
function updatePull(sql: SqlStorage, update: PullUpdate): void {
  const columns: string[] = [];
  const values: (string | number | null)[] = [];
  if (update.headOid !== undefined) {
    columns.push("head_oid = ?", "code_oid = ?");
    values.push(update.headOid, ProvenanceSql.codeOf(sql, update.headOid));
  }
  if (update.headGoneAt !== undefined) {
    columns.push("head_gone_at = ?");
    values.push(update.headGoneAt);
  }
  if (update.base !== undefined) {
    columns.push("base_ref = ?", "base_oid = ?");
    values.push(update.base.ref, update.base.oid);
  }
  // The size was this head's against this base: unknown again until the engine counts the new one.
  if (update.headOid !== undefined || update.base !== undefined)
    columns.push(
      "commits = NULL",
      "additions = NULL",
      "deletions = NULL",
      "changed_files = NULL",
    );
  if (update.draft !== undefined) {
    columns.push("draft = ?");
    values.push(update.draft ? 1 : 0);
  }
  if (update.maintainerCanModify !== undefined) {
    columns.push("maintainer_can_modify = ?");
    values.push(update.maintainerCanModify ? 1 : 0);
  }
  if (update.revision !== undefined) {
    columns.push("revision = ?");
    values.push(update.revision);
  }
  if (update.decision !== undefined) {
    columns.push("decision = ?");
    values.push(update.decision);
  }
  if (update.merged !== undefined) {
    columns.push(
      "merged_at = ?",
      "merged_by_id = ?",
      "merged_by_owner_id = ?",
      "merged_oid = ?",
      "merge_method = ?",
    );
    values.push(
      update.merged.at,
      update.merged.by.accountId,
      update.merged.by.ownerId,
      update.merged.oid,
      update.merged.method,
    );
  }
  if (update.facts !== undefined) {
    columns.push(
      "facts_head = ?",
      "mergeable = ?",
      "rebaseable = ?",
      "commits = ?",
      "additions = ?",
      "deletions = ?",
      "changed_files = ?",
    );
    values.push(
      update.facts.head,
      update.facts.mergeable,
      update.facts.rebaseable === null ? null : update.facts.rebaseable ? 1 : 0,
      update.facts.commits,
      update.facts.additions,
      update.facts.deletions,
      update.facts.changedFiles,
    );
  }
  if (update.waitingOn !== undefined) {
    columns.push("waiting_on = ?");
    values.push(JSON.stringify(update.waitingOn));
  }
  columns.push("version = version + 1");
  sql
    .exec(
      "UPDATE pulls SET " +
        columns.join(", ") +
        " WHERE number = ? RETURNING number",
      ...values,
      update.number,
    )
    .toArray();
}

/**
 * The head follows a commit that stands for the same code (Refs.Write.standsFor): no new revision, so
 * what was decided at this one stands. Its size and mergeability are the new head's to compute.
 */
function followHead(sql: SqlStorage, number: number, head: Repo.Oid): void {
  sql.exec(
    "UPDATE pulls SET head_oid = ?, commits = NULL, additions = NULL, deletions = NULL, " +
      "changed_files = NULL, version = version + 1 WHERE number = ?",
    head,
    number,
  );
}

function selectPullRow(sql: SqlStorage, number: number): PullRow | undefined {
  return sql
    .exec<PullRow>(
      "SELECT " + PULL_COLUMNS + " FROM pulls p WHERE p.number = ?",
      number,
    )
    .toArray()[0];
}

/**
 * Why pull `number`'s head can't be read or merged here, or null: its fork was deleted and the base
 * kept no copy of the head (Pulls.HEAD_GONE). One local read.
 */
function headGoneWhy(
  sql: SqlStorage,
  repoId: number,
  number: number,
): string | null {
  const row = selectPullRow(sql, number);
  if (
    row === undefined ||
    row.headRepoId === repoId ||
    row.headGoneAt === null ||
    row.headKeptAt !== null
  )
    return null;
  return ForksSql.selectHeadCopy(sql, number, row.headOid).oid === row.headOid
    ? null
    : Pulls.HEAD_GONE;
}

/** The reviews' outcome: the decisive verdict at the current head, else whether anyone reviewed. */
function reviewStateOf(
  sql: SqlStorage,
  row: PullRow,
): Pulls.ReviewStateSummary {
  if (row.decision === "approved") return "approved";
  if (row.decision === "changes_requested") return "changes_requested";
  const spoke = sql
    .exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM reviews WHERE number = ? AND state <> 'DISMISSED'",
      row.number,
    )
    .one().n;
  return spoke > 0 ? "commented" : "none";
}

function fromPullRow(
  sql: SqlStorage,
  repoId: number,
  row: PullRow,
  issue: Issues.Val,
  withSessions: boolean,
): Pulls.Stored {
  const current = row.factsHead === row.headOid;
  const reviewers = selectReviewers(sql, row.number);
  return {
    repoId,
    number: row.number,
    head: {
      // A proposal has no branch: its head is named as fetch serves it (main's shape).
      ref: row.topic === null ? row.headRef : Pulls.proposalRef(row.number),
      oid: row.headOid,
      repoId: row.headRepoId,
      goneAt: row.headGoneAt,
    },
    headCopy:
      row.headRepoId === repoId
        ? null
        : {
            ...ForksSql.selectHeadCopy(sql, row.number, row.headOid),
            // Stored here as its fork went, whatever an earlier copy said.
            ...(row.headKeptAt === null ? {} : { missing: null }),
          },
    base: { ref: row.baseRef, oid: row.baseOid, repoId },
    draft: row.draft !== 0,
    maintainerCanModify: row.maintainerCanModify !== 0,
    issue,
    merged:
      row.mergedAt === null || row.mergedById === null || row.mergedOid === null
        ? null
        : {
            at: row.mergedAt,
            by: actorOf(row.mergedById, row.mergedByOwnerId),
            oid: row.mergedOid,
            method: oneOf(METHODS, row.mergeMethod, "merge"),
          },
    mergeable: current ? oneOf(MERGEABLE, row.mergeable, "unknown") : "unknown",
    rebaseable:
      current && row.rebaseable !== null ? row.rebaseable !== 0 : null,
    reviewState: reviewStateOf(sql, row),
    waitingOn: waitingOnOf(row.waitingOn),
    requestedReviewers: reviewers.accounts,
    requestedTeams: reviewers.teams,
    authorRelation: issue.authorRelation,
    commits: row.commits,
    additions: row.additions,
    deletions: row.deletions,
    changedFiles: row.changedFiles,
    revision: row.revision,
    reviewComments: countReviewComments(sql, row.number),
    sessions: withSessions ? selectSessions(sql, row.number) : null,
    sessionsTotal: withSessions
      ? ProvenanceSql.pullSessionsTotal(sql, row.number)
      : null,
    version: String(row.version) + "." + issue.version,
  };
}

/** A pull request's live line comments. */
function countReviewComments(sql: SqlStorage, number: number): number {
  return sql
    .exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM review_comments WHERE number = ? AND deleted_at IS NULL",
      number,
    )
    .one().n;
}

/** The whole stored pull, with its issue part and sessions. */
function selectPull(
  sql: SqlStorage,
  repoId: number,
  number: number,
): Pulls.Stored | undefined {
  const row = selectPullRow(sql, number);
  const issue = IssuesSql.select(sql, repoId, number);
  return row === undefined || issue === undefined
    ? undefined
    : fromPullRow(sql, repoId, row, issue, true);
}

/**
 * One page of pulls matching `query`, at most `limit`, keyset-paged on (sort key, number). Sessions
 * are left out (null), as GitHub's lists leave out per-pull detail.
 */
function selectPulls(
  sql: SqlStorage,
  repoId: number,
  query: Pulls.Query,
  limit: number,
  skip = 0,
): Issues.List<Pulls.Stored> {
  const where: string[] = [];
  const values: (string | number)[] = [];
  if (query.base !== undefined) {
    where.push("p.base_ref = ?");
    values.push(query.base);
  }
  if (query.head !== undefined) {
    where.push("p.head_repo_id = ? AND p.head_ref = ?");
    values.push(query.head.repoId, query.head.ref);
  }
  if (query.numbers !== undefined) {
    where.push("p.number IN (SELECT value FROM json_each(?))");
    values.push(JSON.stringify(query.numbers));
  }
  const counts = IssuesSql.countStates(
    sql,
    "pulls p JOIN issues i ON i.number = p.number",
    where,
    values,
  );
  const state = query.state ?? "open";
  if (state !== "all") {
    where.push("i.state = ?");
    values.push(state);
  }
  const key =
    (query.sort ?? "created") === "created" ? "p.number" : "i.updated_at";
  const desc = (query.direction ?? "desc") === "desc";
  const cursor =
    query.cursor === undefined
      ? undefined
      : IssuesSql.decodeCursor(query.cursor);
  if (cursor !== undefined) {
    where.push(
      "(" +
        key +
        (desc ? " < ?" : " > ?") +
        " OR (" +
        key +
        " = ? AND p.number" +
        (desc ? " < ?" : " > ?") +
        "))",
    );
    values.push(cursor.key, cursor.key, cursor.number);
  }
  const order = desc ? " DESC" : " ASC";
  const rows = sql
    .exec<PullRow & { readonly sortKey: number }>(
      "SELECT " +
        PULL_COLUMNS +
        ", " +
        key +
        " AS sortKey FROM pulls p JOIN issues i ON i.number = p.number" +
        (where.length > 0 ? " WHERE " + where.join(" AND ") : "") +
        " ORDER BY sortKey" +
        order +
        ", p.number" +
        order +
        " LIMIT ? OFFSET ?",
      ...values,
      limit + 1,
      skip,
    )
    .toArray();
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    items: page.flatMap((row) => {
      const issue = IssuesSql.select(sql, repoId, row.number);
      return issue === undefined
        ? []
        : [fromPullRow(sql, repoId, row, issue, false)];
    }),
    next:
      rows.length > limit && last !== undefined
        ? String(last.sortKey) + "." + String(last.number)
        : null,
    counts,
  };
}

/** The open pulls whose head is `ref` in repository `headRepoId`: a push moves each. */
function selectOpenPullsWithHead(
  sql: SqlStorage,
  headRepoId: number,
  ref: string,
  limit: number,
): number[] {
  return sql
    .exec<{ number: number }>(
      "SELECT p.number FROM pulls p JOIN issues i ON i.number = p.number " +
        "WHERE p.head_repo_id = ? AND p.head_ref = ? AND i.state = 'open' ORDER BY p.number LIMIT ?",
      headRepoId,
      ref,
      limit,
    )
    .toArray()
    .map((r) => r.number);
}

/** Pulls headed in repository `headRepoId` marked head-gone (`gone`), or not, by number, at most `limit`. */
function selectPullsHeadedIn(
  sql: SqlStorage,
  headRepoId: number,
  gone: boolean,
  limit: number,
): number[] {
  return sql
    .exec<{ number: number }>(
      `SELECT number FROM pulls WHERE head_repo_id = ? AND head_gone_at IS ${gone ? "NOT NULL" : "NULL"} ORDER BY number LIMIT ?`,
      headRepoId,
      limit,
    )
    .toArray()
    .map((r) => r.number);
}

/**
 * A head-gone pull's head is among this repository's own packs now (migrations/pulls 0014): its
 * refs/pull/<n>/head is advertised again. Not a change anyone sees on the pull, so no version bump.
 */
function markHeadKept(sql: SqlStorage, number: number, now: Repo.Millis): void {
  sql.exec(
    "UPDATE pulls SET head_kept_at = ? WHERE number = ? AND head_kept_at IS NULL",
    now,
    number,
  );
}

/** The fork is back: its next heads are stored by copies, so nothing says they're kept already. */
function clearHeadKept(sql: SqlStorage, number: number): void {
  sql.exec("UPDATE pulls SET head_kept_at = NULL WHERE number = ?", number);
}

/**
 * The first pull after `after` (by number) whose head repository `headRepoId` was deleted, and whose
 * commits weren't let go of: the next a base adopts a head for (forks/adopt). Merged ones too: a
 * squash or rebase never brought the head's own commits here, and refs/pull/<n>/head keeps them,
 * as GitHub does. One indexed read.
 */
function selectGoneHeadedIn(
  sql: SqlStorage,
  headRepoId: number,
  after: number,
): number | undefined {
  return sql
    .exec<{ number: number }>(
      "SELECT number FROM pulls WHERE head_repo_id = ? AND head_gone_at IS NOT NULL " +
        "AND let_go_at IS NULL AND number > ? ORDER BY number LIMIT 1",
      headRepoId,
      after,
    )
    .toArray()[0]?.number;
}

/**
 * The open pulls whose head is one of `refs` in this repository, by head then number: the branches
 * page's pulls, one statement for the page's heads. At most `limit`.
 */
function selectOpenPullsForHeads(
  sql: SqlStorage,
  repoId: number,
  refs: readonly string[],
  limit: number,
): Pulls.Stored[] {
  if (refs.length === 0) return [];
  const numbers = sql
    .exec<{ number: number }>(
      "SELECT p.number FROM pulls p JOIN issues i ON i.number = p.number " +
        "WHERE p.head_repo_id = ? AND p.head_ref IN (" +
        refs.map(() => "?").join(", ") +
        ") AND i.state = 'open' ORDER BY p.head_ref, p.number LIMIT ?",
      repoId,
      ...refs,
      limit,
    )
    .toArray();
  return numbers.flatMap((r) => {
    const pull = selectPull(sql, repoId, r.number);
    return pull === undefined ? [] : [pull];
  });
}

/**
 * Of `oids`, those that are or were a pull request's head, with the newest such pull's number: each
 * a lookup in pull_revisions_head. A ref log page's commits, so its length bounds them.
 */
function selectProposedAt(
  sql: SqlStorage,
  oids: readonly (Repo.Oid | null)[],
): ReadonlyMap<string | null, number> {
  return new Map(
    sql
      .exec<{ oid: string; number: number }>(
        "SELECT head_oid AS oid, max(number) AS number FROM pull_revisions " +
          "WHERE head_oid IN (SELECT value FROM json_each(?)) GROUP BY head_oid",
        JSON.stringify(oids),
      )
      .toArray()
      .map((r) => [r.oid, r.number] as const),
  );
}

/** A pull that merged as one of the commits asked about (pulls_merged_oid). */
interface MergedAs {
  readonly number: number;
  readonly mergedOid: Repo.Oid;
  readonly headOid: Repo.Oid;
  readonly headRepoId: number | null;
  readonly authorId: Repo.AccountId;
  readonly authorOwnerId: Repo.AccountId | null;
}

/** The pulls that merged as one of `oids`, with their own heads and who opened them. */
function selectMergedAs(
  sql: SqlStorage,
  oids: readonly Repo.Oid[],
): MergedAs[] {
  return sql
    .exec<{
      number: number;
      mergedOid: string;
      headOid: string;
      headRepoId: number | null;
      authorId: number;
      authorOwnerId: number | null;
    }>(
      "SELECT p.number, p.merged_oid AS mergedOid, p.head_oid AS headOid, p.head_repo_id AS headRepoId, " +
        "i.author_id AS authorId, i.author_owner_id AS authorOwnerId " +
        "FROM pulls p JOIN issues i ON i.number = p.number " +
        "WHERE p.merged_oid IN (SELECT value FROM json_each(?)) ORDER BY p.number",
      JSON.stringify(oids),
    )
    .toArray();
}

/** A merged pull request's opener. */
interface Brought {
  readonly number: number;
  readonly opener: Repo.Actor;
}

type BroughtRow = {
  readonly number: number;
  readonly authorId: number;
  readonly authorOwnerId: number | null;
};

const broughtOf = (r: BroughtRow): Brought => ({
  number: r.number,
  opener: { accountId: r.authorId, ownerId: r.authorOwnerId },
});

const BROUGHT =
  "SELECT p.number, i.author_id AS authorId, i.author_owner_id AS authorOwnerId " +
  "FROM pulls p JOIN issues i ON i.number = p.number ";

/** The pulls merged into `branch` from `since` on, the newest `limit`. */
function selectMergedInto(
  sql: SqlStorage,
  branch: string,
  since: number,
  limit: number,
): Brought[] {
  return sql
    .exec<BroughtRow>(
      BROUGHT +
        "WHERE p.base_ref = ? AND p.merged_at >= ? ORDER BY p.merged_at DESC, p.number DESC LIMIT ?",
      branch,
      since,
      limit,
    )
    .toArray()
    .map(broughtOf);
}

/** The merged pull that had `oid` as a head, the first of them. */
function selectMergedWithHead(
  sql: SqlStorage,
  oid: Repo.Oid,
): Brought | undefined {
  return sql
    .exec<BroughtRow>(
      BROUGHT +
        "WHERE p.merged_at IS NOT NULL AND p.number IN (SELECT number FROM pull_revisions WHERE head_oid = ?) ORDER BY p.number LIMIT 1",
      oid,
    )
    .toArray()
    .map(broughtOf)[0];
}

/** The pulls that had `oid` as a head or merged as it: the commit page's pulls. */
function selectCommitPulls(
  sql: SqlStorage,
  oid: Repo.Oid,
  limit: number,
): number[] {
  return sql
    .exec<{ number: number }>(
      "SELECT number FROM pull_revisions WHERE head_oid = ? UNION SELECT number FROM pulls WHERE merged_oid = ? " +
        "ORDER BY number LIMIT ?",
      oid,
      oid,
      limit,
    )
    .toArray()
    .map((r) => r.number);
}

// ---- revisions ----

/** The revision at which `head` was pull `number`'s head, or null: one indexed read. */
function selectRevisionOf(
  sql: SqlStorage,
  number: number,
  head: string,
): number | null {
  return (
    sql
      .exec<{ revision: number }>(
        "SELECT revision FROM pull_revisions INDEXED BY pull_revisions_head WHERE head_oid = ? AND number = ? ORDER BY revision DESC LIMIT 1",
        head,
        number,
      )
      .toArray()[0]?.revision ?? null
  );
}

function insertRevision(
  sql: SqlStorage,
  number: number,
  revision: number,
  head: Repo.Oid,
  base: Repo.Oid,
  /** The act that brought the head. */
  act: Acts.Def,
  at: Repo.Millis,
): void {
  const by = Acts.actorOf(act);
  sql
    .exec(
      "INSERT INTO pull_revisions (number, revision, head_oid, base_oid, by_id, by_owner_id, act, at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING number",
      number,
      revision,
      head,
      base,
      by?.accountId ?? null,
      by?.ownerId ?? null,
      ActsSql.put(sql, act),
      at,
    )
    .toArray();
}

/** The act that brought `head` to pull `number`, the last time it did; undefined: it never was there. */
function selectHeadAct(
  sql: SqlStorage,
  number: number,
  head: string,
): Acts.Val | undefined {
  const row = sql
    .exec<{ act: number }>(
      "SELECT act FROM pull_revisions INDEXED BY pull_revisions_head WHERE head_oid = ? AND number = ? ORDER BY revision DESC LIMIT 1",
      head,
      number,
    )
    .toArray()[0];
  return row === undefined ? undefined : ActsSql.select(sql, row.act);
}

/** When the author last pushed (a revision after the first), at or before `before`; 0 if never. */
function selectLastPushAt(
  sql: SqlStorage,
  number: number,
  before: number,
): number {
  return (
    sql
      .exec<{ at: number | null }>(
        "SELECT MAX(at) AS at FROM pull_revisions WHERE number = ? AND revision > 1 AND at <= ?",
        number,
        before,
      )
      .one().at ?? 0
  );
}

// ---- requested reviewers ----

interface Reviewers {
  readonly accounts: Repo.AccountId[];
  readonly teams: number[];
}

function selectReviewers(sql: SqlStorage, number: number): Reviewers {
  const accounts: number[] = [];
  const teams: number[] = [];
  for (const row of sql
    .exec<{ kind: string; reviewerId: number }>(
      "SELECT kind, reviewer_id AS reviewerId FROM pull_reviewers WHERE number = ? ORDER BY kind, reviewer_id LIMIT ?",
      number,
      Pulls.MAX_REQUESTED,
    )
    .toArray())
    (row.kind === "team" ? teams : accounts).push(row.reviewerId);
  return { accounts, teams };
}

/** Open pull requests that ask `reviewerId` (an account) for a review, by number, at most `limit`. */
function selectOpenRequestsOf(
  sql: SqlStorage,
  reviewerId: number,
  limit: number,
): number[] {
  return sql
    .exec<{ number: number }>(
      "SELECT r.number FROM pull_reviewers r JOIN issues i ON i.number = r.number " +
        "WHERE r.kind = 'account' AND r.reviewer_id = ? AND i.state = 'open' ORDER BY r.number LIMIT ?",
      reviewerId,
      limit,
    )
    .toArray()
    .map((r) => r.number);
}

/**
 * The review requests on `authorId`'s open pull requests, at most `limit`, by number: what a retired
 * agent asked of others, which nobody is asking any more (agent-work's handBack).
 */
function selectOpenRequestsOn(
  sql: SqlStorage,
  authorId: number,
  limit: number,
): { readonly number: number; readonly reviewerId: number }[] {
  return sql
    .exec<{ number: number; reviewerId: number }>(
      "SELECT r.number, r.reviewer_id AS reviewerId FROM pull_reviewers r JOIN issues i ON i.number = r.number " +
        "WHERE r.kind = 'account' AND i.author_id = ? AND i.state = 'open' " +
        "ORDER BY r.number, r.reviewer_id LIMIT ?",
      authorId,
      limit,
    )
    .toArray();
}

/** Pull `number`'s requested reviewers that are accounts, with the act that asked each. */
function selectRequested(
  sql: SqlStorage,
  number: number,
): {
  readonly accountId: Repo.AccountId;
  readonly act: Acts.Id;
}[] {
  return sql
    .exec<{ accountId: number; act: number }>(
      "SELECT reviewer_id AS accountId, act FROM pull_reviewers WHERE number = ? AND kind = 'account' ORDER BY reviewer_id LIMIT ?",
      number,
      Pulls.MAX_REQUESTED,
    )
    .toArray();
}

/** How many reviewers and teams pull `number` has requested: a range of the primary key. */
function countReviewers(sql: SqlStorage, number: number): number {
  return sql
    .exec<{ n: number }>(
      "SELECT count(*) AS n FROM pull_reviewers WHERE number = ?",
      number,
    )
    .one().n;
}

/**
 * Request a review, keeping the act that asked: a hook's start: {reviewer} starts only an agent a
 * writer asked.
 */
function insertReviewer(
  sql: SqlStorage,
  number: number,
  kind: "account" | "team",
  reviewerId: number,
  act: Acts.Def,
  at: Repo.Millis,
): boolean {
  return (
    sql
      .exec(
        "INSERT OR IGNORE INTO pull_reviewers (number, kind, reviewer_id, requested_by, act, at) VALUES (?, ?, ?, ?, ?, ?) RETURNING number",
        number,
        kind,
        reviewerId,
        act.accountId,
        ActsSql.put(sql, act),
        at,
      )
      .toArray().length > 0
  );
}

function deleteReviewer(
  sql: SqlStorage,
  number: number,
  kind: "account" | "team",
  reviewerId: number,
): boolean {
  return (
    sql
      .exec(
        "DELETE FROM pull_reviewers WHERE number = ? AND kind = ? AND reviewer_id = ? RETURNING number",
        number,
        kind,
        reviewerId,
      )
      .toArray().length > 0
  );
}

// ---- reviews ----

type ReviewInsert = {
  readonly reviewId: number;
  readonly number: number;
  readonly author: Repo.Actor;
  readonly authorRelation: Issues.AuthorRelation;
  readonly state: "COMMENTED" | "APPROVED" | "CHANGES_REQUESTED";
  readonly body: string;
  readonly revision: number;
  readonly commitOid: Repo.Oid;
  readonly teams: readonly number[];
  /** The act that gives it: whose side it's on, and what its giver could do. */
  readonly act: Acts.Def;
  /** Who delegated it, when it was given through a decision. */
  readonly delegatedBy: readonly Repo.AccountId[];
  readonly at: Repo.Millis;
  /** As judged (IssuesReach.storedReach). */
  readonly reach: string | null;
};

function insertReview(sql: SqlStorage, review: ReviewInsert): void {
  sql
    .exec(
      "INSERT INTO reviews (review_id, number, author_id, author_owner_id, author_via, author_via_app, author_relation, state, body, " +
        "revision, commit_oid, teams, delegated_by, act, submitted_at, updated_at, reach) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING review_id",
      review.reviewId,
      review.number,
      review.author.accountId,
      review.author.ownerId,
      review.author.via ?? null,
      review.author.viaApp ?? null,
      review.authorRelation,
      review.state,
      review.body,
      review.revision,
      review.commitOid,
      JSON.stringify(review.teams),
      JSON.stringify(review.delegatedBy),
      ActsSql.put(sql, review.act),
      review.at,
      review.at,
      review.reach,
    )
    .toArray();
  // The reviewer's standing review: an approval or change request always; a comment only over
  // another comment, so a later remark doesn't hide a verdict.
  sql
    .exec(
      "INSERT INTO review_verdicts (number, author_id, review_id) VALUES (?, ?, ?) " +
        "ON CONFLICT (number, author_id) DO UPDATE SET review_id = excluded.review_id " +
        "WHERE ? <> 'COMMENTED' OR (SELECT state FROM reviews WHERE review_id = review_verdicts.review_id) = 'COMMENTED' " +
        "RETURNING review_id",
      review.number,
      review.author.accountId,
      review.reviewId,
      review.state,
    )
    .toArray();
}

/**
 * Each reviewer's standing review on pull `number` (review_verdicts), the most recent first, at
 * most `limit`, and how many reviewers have one.
 */
function selectReviewerVerdicts(
  sql: SqlStorage,
  repoId: number,
  number: number,
  limit: number,
): { readonly items: readonly Pulls.ReviewVal[]; readonly total: number } {
  const rows = sql
    .exec<ReviewRow>(
      "SELECT " +
        "r.review_id AS reviewId, r.number, r.author_id AS authorId, r.author_owner_id AS authorOwnerId, " +
        "r.author_via AS authorVia, r.author_via_app AS authorViaApp, r.author_relation AS authorRelation, r.state, r.body, r.revision, r.commit_oid AS commitOid, r.teams, " +
        "r.delegated_by AS delegatedBy, r.submitted_at AS submittedAt, r.version, r.reach" +
        " FROM review_verdicts v JOIN reviews r ON r.review_id = v.review_id " +
        "WHERE v.number = ? ORDER BY v.review_id DESC LIMIT ?",
      number,
      limit,
    )
    .toArray();
  const total = sql
    .exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM review_verdicts WHERE number = ?",
      number,
    )
    .one().n;
  return { items: rows.map((row) => fromReviewRow(repoId, row)), total };
}

function selectReviewRow(
  sql: SqlStorage,
  number: number,
  reviewId: number,
): ReviewRow | undefined {
  return sql
    .exec<ReviewRow>(
      "SELECT " +
        REVIEW_COLUMNS +
        " FROM reviews WHERE number = ? AND review_id = ?",
      number,
      reviewId,
    )
    .toArray()[0];
}

/** Whether pull `number` is a draft; undefined when there's no such pull. */
function selectDraft(sql: SqlStorage, number: number): boolean | undefined {
  const row = sql
    .exec<{ draft: number }>("SELECT draft FROM pulls WHERE number = ?", number)
    .toArray()[0];
  return row === undefined ? undefined : row.draft !== 0;
}

/** One review, read by id: a timeline's `reviewed` event names it. */
function selectReview(
  sql: SqlStorage,
  repoId: number,
  number: number,
  reviewId: number,
): Pulls.ReviewVal | undefined {
  const row = selectReviewRow(sql, number, reviewId);
  return row === undefined ? undefined : fromReviewRow(repoId, row);
}

/** How a page walks its ids: which are past its cursor, and the way it sorts them. */
const ORDERED: Readonly<
  Record<Pulls.PageOrder, { readonly past: string; readonly by: string }>
> = {
  asc: { past: ">", by: "ASC" },
  desc: { past: "<", by: "DESC" },
};

/** The id a page starts past; 0, a first page's, is every id newest first too. */
const pastOf = (order: Pulls.PageOrder, after: number): number =>
  order === "desc" && after === 0 ? Number.MAX_SAFE_INTEGER : after;

/** One page of a pull's submitted reviews, oldest first, after review `after`. */
function selectReviews(
  sql: SqlStorage,
  repoId: number,
  number: number,
  after: number,
  limit: number,
  order: Pulls.PageOrder = "asc",
  skip = 0,
): Repo.Page<Pulls.ReviewVal> {
  const rows = sql
    .exec<ReviewRow>(
      "SELECT " +
        REVIEW_COLUMNS +
        " FROM reviews WHERE number = ? AND review_id " +
        ORDERED[order].past +
        " ? ORDER BY review_id " +
        ORDERED[order].by +
        " LIMIT ? OFFSET ?",
      number,
      pastOf(order, after),
      limit + 1,
      skip,
    )
    .toArray();
  const page = rows.slice(0, limit);
  return {
    items: page.map((row) => fromReviewRow(repoId, row)),
    next:
      rows.length > limit ? String(page[page.length - 1]?.reviewId ?? 0) : null,
  };
}

/** The approvals and change requests standing at `revision`: (review, author) pairs. */
function selectStanding(
  sql: SqlStorage,
  number: number,
  revision: number,
): {
  readonly reviewId: number;
  readonly authorId: number;
  readonly state: string;
  readonly teams: readonly number[];
}[] {
  return sql
    .exec<{ reviewId: number; authorId: number; state: string; teams: string }>(
      "SELECT review_id AS reviewId, author_id AS authorId, state, teams FROM reviews " +
        "WHERE number = ? AND revision = ? AND state IN ('APPROVED', 'CHANGES_REQUESTED') ORDER BY review_id",
      number,
      revision,
    )
    .toArray()
    .map((r) => ({ ...r, teams: numbersIn(r.teams) }));
}

/**
 * Each reviewer's latest verdict, the most recently changed first (a dismissal changes it), at
 * most `limit`: what the Tenant's review list keeps by reviewer, with the revision it was given at.
 */
function selectLatestVerdicts(
  sql: SqlStorage,
  number: number,
  limit: number,
): {
  readonly authorId: number;
  readonly state: string;
  readonly revision: number;
}[] {
  return sql
    .exec<{ authorId: number; state: string; revision: number }>(
      "SELECT r.author_id AS authorId, r.state, r.revision " +
        "FROM reviews r JOIN (SELECT MAX(review_id) AS id FROM reviews " +
        "WHERE number = ? AND state IN ('APPROVED', 'CHANGES_REQUESTED', 'DISMISSED') GROUP BY author_id) v " +
        "ON r.review_id = v.id ORDER BY r.updated_at DESC, r.review_id DESC LIMIT ?",
      number,
      limit,
    )
    .toArray();
}

/**
 * Who has left a COMMENTED review, the latest to first, at most `limit`: GitHub's Reviewers field
 * counts them beside who was asked and who gave a verdict (project-items-ops.ts reviewersOf).
 */
function selectCommenters(
  sql: SqlStorage,
  number: number,
  limit: number,
): number[] {
  return sql
    .exec<{ authorId: number }>(
      "SELECT author_id AS authorId FROM reviews WHERE number = ? AND state = 'COMMENTED' " +
        "GROUP BY author_id ORDER BY MAX(review_id) DESC LIMIT ?",
      number,
      limit,
    )
    .toArray()
    .map((r) => r.authorId);
}

/** A pull's current revision; 0 when there's no such pull. */
function selectRevision(sql: SqlStorage, number: number): number {
  return (
    sql
      .exec<{ revision: number }>(
        "SELECT revision FROM pulls WHERE number = ?",
        number,
      )
      .toArray()[0]?.revision ?? 0
  );
}

/** The most reviewers' verdicts the gate weighs; selectVerdicts answers one more to say "past it". */
const MAX_VERDICTS = 1000;

/**
 * Whether one more reviewer's verdict would put pull `number` past MAX_VERDICTS reviewers the gate
 * weighs: `authorId` has none there yet, and MAX_VERDICTS others have (one bounded count).
 */
function verdictsFull(
  sql: SqlStorage,
  number: number,
  authorId: number,
): boolean {
  const row = sql
    .exec<{ n: number; mine: number }>(
      "SELECT count(DISTINCT author_id) AS n, count(CASE WHEN author_id = ? THEN 1 END) AS mine " +
        "FROM reviews WHERE number = ? AND state IN ('APPROVED', 'CHANGES_REQUESTED', 'DISMISSED')",
      authorId,
      number,
    )
    .one();
  return row.mine === 0 && row.n >= MAX_VERDICTS;
}

/**
 * Each reviewer's latest verdict (approve, request changes, or a dismissal of either), at any
 * revision: the gate's input. At most one row per reviewer, and reviewers per pull are bounded by
 * submitReview, so this is bounded work.
 */
function selectVerdicts(
  sql: SqlStorage,
  number: number,
): {
  readonly authorId: number;
  readonly authorOwnerId: number | null;
  readonly authorChain: readonly number[];
  readonly countsAs: Reach.CountsAs | null;
  readonly state: string;
  readonly revision: number;
  readonly teams: readonly number[];
}[] {
  return sql
    .exec<{
      authorId: number;
      authorOwnerId: number | null;
      authorChain: string;
      roleFrom: number | null;
      roleFromLogin: string | null;
      state: string;
      revision: number;
      teams: string;
    }>(
      "SELECT r.author_id AS authorId, r.author_owner_id AS authorOwnerId, a.chain AS authorChain, " +
        "a.role_from AS roleFrom, a.role_from_login AS roleFromLogin, r.state, r.revision, r.teams " +
        "FROM reviews r JOIN acts a ON a.id = r.act JOIN (SELECT MAX(review_id) AS id FROM reviews " +
        "WHERE number = ? AND state IN ('APPROVED', 'CHANGES_REQUESTED', 'DISMISSED') GROUP BY author_id) v " +
        "ON r.review_id = v.id ORDER BY r.author_id LIMIT ?",
      number,
      MAX_VERDICTS + 1,
    )
    .toArray()
    .map(({ roleFrom, roleFromLogin, ...r }) => ({
      ...r,
      authorChain: numbersIn(r.authorChain),
      countsAs:
        roleFrom === null
          ? null
          : { accountId: roleFrom, login: roleFromLogin ?? "" },
      teams: numbersIn(r.teams),
    }));
}

/** Who pushed revision `revision` of pull `number`, if anyone is recorded. */
function selectPusher(
  sql: SqlStorage,
  number: number,
  revision: number,
): {
  readonly accountId: Repo.AccountId | null;
  readonly countsAs: Reach.CountsAs | null;
  readonly runPeople: readonly Repo.AccountId[];
} | null {
  const row = sql
    .exec<{ act: number }>(
      "SELECT act FROM pull_revisions WHERE number = ? AND revision = ?",
      number,
      revision,
    )
    .toArray()[0];
  if (row === undefined) return null;
  const act = ActsSql.select(sql, row.act);
  // A CI job's push is no account's: its run's people stand for it.
  const accountId =
    act.accountId === null || isBuiltinBot(act.accountId)
      ? null
      : act.accountId;
  const runPeople = ActsSql.runPeopleOf(sql, act);
  return accountId === null && runPeople.length === 0
    ? null
    : { accountId, countsAs: act.roleFrom, runPeople };
}

/** How many of a pull's threads are unresolved (outdated ones too, as GitHub counts). */
function countUnresolvedThreads(sql: SqlStorage, number: number): number {
  return sql
    .exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM review_threads t JOIN review_comments c ON c.comment_id = t.root_id " +
        "WHERE t.number = ? AND t.resolved_at IS NULL AND c.deleted_at IS NULL",
      number,
    )
    .one().n;
}

/** The approvals at an earlier head than `revision`: what a push dismisses as stale. */
function selectStaleApprovals(
  sql: SqlStorage,
  number: number,
  revision: number,
): ReviewRow[] {
  return sql
    .exec<ReviewRow>(
      "SELECT " +
        REVIEW_COLUMNS +
        " FROM reviews WHERE number = ? AND revision < ? AND state = 'APPROVED'",
      number,
      revision,
    )
    .toArray();
}

/** Whether githost itself ever dismissed review `reviewId` (a push or a new base; no actor). */
function wasDismissedByGithost(sql: SqlStorage, reviewId: number): boolean {
  return (
    sql
      .exec(
        `SELECT version FROM ${VERSIONS_TABLE} WHERE thing_id = ? AND actor IS NULL LIMIT 1`,
        "review/" + String(reviewId),
      )
      .toArray().length > 0
  );
}

/** Whether pull `number` took another base at or after `since`. */
function baseChangedSince(
  sql: SqlStorage,
  number: number,
  since: Repo.Millis,
): boolean {
  return (
    sql
      .exec(
        `SELECT version FROM ${VERSIONS_TABLE} WHERE thing_id = ? AND at >= ? LIMIT 1`,
        "pull/" + String(number) + "/base",
        since,
      )
      .toArray().length > 0
  );
}

function updateReview(
  sql: SqlStorage,
  reviewId: number,
  state: string,
  body: string,
  now: Repo.Millis,
): void {
  sql
    .exec(
      "UPDATE reviews SET state = ?, body = ?, updated_at = ?, version = version + 1 WHERE review_id = ? RETURNING review_id",
      state,
      body,
      now,
      reviewId,
    )
    .toArray();
}

/**
 * Who spoke last on a pull, other than its author: the latest review or review comment time, and
 * the latest of the author's own, in this aspect's tables. Turn-taking reads these with the issue
 * part's comments (IssuesSql.selectLastCommentAt), in PullsOps.waitingOn.
 */
function selectLastSpoke(
  sql: SqlStorage,
  number: number,
  author: Repo.AccountId,
  others: boolean,
  before: number,
): number {
  const op = others ? "<>" : "=";
  return (
    sql
      .exec<{ at: number | null }>(
        "SELECT MAX(at) AS at FROM (" +
          "SELECT created_at AS at FROM review_comments WHERE number = ? AND deleted_at IS NULL AND author_id " +
          op +
          " ? " +
          "UNION ALL SELECT submitted_at FROM reviews WHERE number = ? AND author_id " +
          op +
          " ?) WHERE at <= ?",
        number,
        author,
        number,
        author,
        before,
      )
      .one().at ?? 0
  );
}

/** The reviewers who spoke in (since, until]: the round the author answered. */
function selectSpeakers(
  sql: SqlStorage,
  number: number,
  author: Repo.AccountId,
  since: number,
  until: number,
): number[] {
  return sql
    .exec<{ accountId: number }>(
      "SELECT author_id AS accountId FROM review_comments WHERE number = ? AND deleted_at IS NULL AND author_id <> ? AND created_at > ? AND created_at <= ? " +
        "UNION SELECT author_id FROM reviews WHERE number = ? AND author_id <> ? AND submitted_at > ? AND submitted_at <= ? " +
        "ORDER BY accountId",
      number,
      author,
      since,
      until,
      number,
      author,
      since,
      until,
    )
    .toArray()
    .map((r) => r.accountId);
}

// ---- review comments and threads ----

type ReviewCommentInsert = {
  readonly commentId: number;
  readonly number: number;
  readonly reviewId: number | null;
  readonly author: Repo.Actor;
  readonly authorRelation: Issues.AuthorRelation;
  readonly body: string;
  readonly path: string;
  readonly line: number;
  readonly side: Pulls.DiffSide;
  readonly startLine: number | null;
  readonly startSide: Pulls.DiffSide | null;
  readonly commitOid: Repo.Oid;
  readonly diffHunk: string;
  readonly inReplyTo: number | null;
  readonly at: Repo.Millis;
  /** As judged (IssuesReach.storedReach). */
  readonly reach: string | null;
};

function insertReviewComment(sql: SqlStorage, c: ReviewCommentInsert): void {
  sql
    .exec(
      "INSERT INTO review_comments (comment_id, number, review_id, author_id, author_owner_id, author_via, author_via_app, " +
        "author_relation, body, path, line, side, start_line, start_side, commit_oid, original_commit_oid, original_line, " +
        "original_start_line, diff_hunk, in_reply_to, root_id, created_at, reach) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, " +
        // A reply joins its parent's thread (the parent's root, or the parent itself); a root is its own.
        "COALESCE((SELECT COALESCE(root_id, comment_id) FROM review_comments WHERE comment_id = ?), ?), ?, ?) " +
        "RETURNING comment_id",
      c.commentId,
      c.number,
      c.reviewId,
      c.author.accountId,
      c.author.ownerId,
      c.author.via ?? null,
      c.author.viaApp ?? null,
      c.authorRelation,
      c.body,
      c.path,
      c.line,
      c.side,
      c.startLine,
      c.startSide,
      c.commitOid,
      c.commitOid,
      c.line,
      c.startLine,
      c.diffHunk,
      c.inReplyTo,
      c.inReplyTo,
      c.commentId,
      c.at,
      c.reach,
    )
    .toArray();
  if (c.inReplyTo === null)
    sql
      .exec(
        "INSERT INTO review_threads (root_id, number, live_count) VALUES (?, ?, 1) RETURNING root_id",
        c.commentId,
        c.number,
      )
      .toArray();
  else threadCounts(sql, c.commentId, 1);
}

/** Its thread's live count moves by `by`, for comment `commentId` (its root, or a reply in it). */
function threadCounts(sql: SqlStorage, commentId: number, by: number): void {
  sql
    .exec(
      "UPDATE review_threads SET live_count = MAX(live_count + ?, 0) WHERE root_id = " +
        "(SELECT COALESCE(root_id, comment_id) FROM review_comments WHERE comment_id = ?) RETURNING root_id",
      by,
      commentId,
    )
    .toArray();
}

/** A review comment's row, live or tombstoned. */
function selectReviewCommentRow(
  sql: SqlStorage,
  commentId: number,
): ReviewCommentRow | undefined {
  return sql
    .exec<ReviewCommentRow>(
      "SELECT " +
        COMMENT_COLUMNS +
        " FROM review_comments WHERE comment_id = ?",
      commentId,
    )
    .toArray()[0];
}

function selectReviewComment(
  sql: SqlStorage,
  repoId: number,
  commentId: number,
): Pulls.ReviewCommentVal | undefined {
  const row = selectReviewCommentRow(sql, commentId);
  return row === undefined || row.deletedAt !== null
    ? undefined
    : fromCommentRow(sql, repoId, row);
}

/** A review comment, live or deleted and still kept: a webhook for its deletion says what it was. */
function selectKeptReviewComment(
  sql: SqlStorage,
  repoId: number,
  commentId: number,
): Pulls.ReviewCommentVal | undefined {
  const row = selectReviewCommentRow(sql, commentId);
  return row === undefined ? undefined : fromCommentRow(sql, repoId, row);
}

/** One page of a pull's live review comments, oldest first, after comment `after`. */
function selectReviewComments(
  sql: SqlStorage,
  repoId: number,
  number: number,
  after: number,
  limit: number,
  skip = 0,
): Repo.Page<Pulls.ReviewCommentVal> {
  const rows = sql
    .exec<ReviewCommentRow>(
      "SELECT " +
        COMMENT_COLUMNS +
        " FROM review_comments WHERE number = ? AND deleted_at IS NULL AND comment_id > ? " +
        "ORDER BY comment_id LIMIT ? OFFSET ?",
      number,
      after,
      limit + 1,
      skip,
    )
    .toArray();
  const page = rows.slice(0, limit);
  return {
    items: page.map((row) => fromCommentRow(sql, repoId, row)),
    next:
      rows.length > limit
        ? String(page[page.length - 1]?.commentId ?? 0)
        : null,
  };
}

/**
 * One page of live review comments by `where` (a pull's review, or the whole repository), oldest
 * first, after comment `after`.
 */
function selectCommentPage(
  sql: SqlStorage,
  repoId: number,
  where: string,
  bindings: readonly number[],
  after: number,
  limit: number,
  skip = 0,
): Repo.Page<Pulls.ReviewCommentVal> {
  const rows = sql
    .exec<ReviewCommentRow>(
      "SELECT " +
        COMMENT_COLUMNS +
        " FROM review_comments WHERE " +
        where +
        " AND deleted_at IS NULL AND comment_id > ? ORDER BY comment_id LIMIT ? OFFSET ?",
      ...bindings,
      after,
      limit + 1,
      skip,
    )
    .toArray();
  const page = rows.slice(0, limit);
  return {
    items: page.map((row) => fromCommentRow(sql, repoId, row)),
    next:
      rows.length > limit
        ? String(page[page.length - 1]?.commentId ?? 0)
        : null,
  };
}

/** One page of a submitted review's live line comments, oldest first. */
function selectReviewCommentsOf(
  sql: SqlStorage,
  repoId: number,
  number: number,
  reviewId: number,
  after: number,
  limit: number,
  skip = 0,
): Repo.Page<Pulls.ReviewCommentVal> {
  return selectCommentPage(
    sql,
    repoId,
    "review_id = ? AND number = ?",
    [reviewId, number],
    after,
    limit,
    skip,
  );
}

/** One page of the repository's live review comments, every pull's, oldest first. */
function selectRepoReviewComments(
  sql: SqlStorage,
  repoId: number,
  after: number,
  limit: number,
  skip = 0,
): Repo.Page<Pulls.ReviewCommentVal> {
  return selectCommentPage(sql, repoId, "1 = 1", [], after, limit, skip);
}

function updateReviewCommentBody(
  sql: SqlStorage,
  commentId: number,
  body: string,
  now: Repo.Millis,
): void {
  sql
    .exec(
      "UPDATE review_comments SET body = ?, updated_at = ?, version = version + 1 WHERE comment_id = ? RETURNING comment_id",
      body,
      now,
      commentId,
    )
    .toArray();
}

function markReviewCommentDeleted(
  sql: SqlStorage,
  commentId: number,
  at: Repo.Millis | null,
  by: Repo.AccountId | null,
): void {
  // A delete of a live comment, or a restore of a deleted one, moves its thread's count.
  const was = sql
    .exec<{ deletedAt: number | null }>(
      "SELECT deleted_at AS deletedAt FROM review_comments WHERE comment_id = ?",
      commentId,
    )
    .toArray()[0];
  if (was !== undefined && (was.deletedAt === null) !== (at === null))
    threadCounts(sql, commentId, at === null ? 1 : -1);
  sql
    .exec(
      "UPDATE review_comments SET deleted_at = ?, deleted_by = ?, version = version + 1 WHERE comment_id = ? RETURNING comment_id",
      at,
      by,
      commentId,
    )
    .toArray();
}

/**
 * A push moved the head: comments on files the push changed lose their line (outdated), so they
 * show against their original commit only. `paths` is the push's changed files, bounded by the
 * engine's diff summary.
 */
function outdateComments(
  sql: SqlStorage,
  number: number,
  paths: readonly string[],
): void {
  if (paths.length === 0) return;
  sql
    .exec(
      "UPDATE review_comments SET line = NULL, start_line = NULL WHERE number = ? AND line IS NOT NULL " +
        "AND path IN (SELECT value FROM json_each(?)) RETURNING comment_id",
      number,
      JSON.stringify(paths),
    )
    .toArray();
}

/**
 * A push to a pull's head, its paths read afterwards (pulls/outdate): comments written up to the
 * push (`at`) on `paths`, or on any path when `paths` is null (the change couldn't be read whole),
 * lose their line. Comments written after it were written against the new head, so they stay.
 */
function outdateCommentsBefore(
  sql: SqlStorage,
  number: number,
  paths: readonly string[] | null,
  at: number,
): void {
  if (paths !== null && paths.length === 0) return;
  sql
    .exec(
      "UPDATE review_comments SET line = NULL, start_line = NULL WHERE number = ? AND line IS NOT NULL " +
        "AND created_at <= ?" +
        (paths === null
          ? ""
          : " AND path IN (SELECT value FROM json_each(?))") +
        " RETURNING comment_id",
      ...(paths === null ? [number, at] : [number, at, JSON.stringify(paths)]),
    )
    .toArray();
}

/** The root of the thread `commentId` is in: one key read. */
function selectThreadRoot(
  sql: SqlStorage,
  commentId: number,
): number | undefined {
  const row = sql
    .exec<{ root: number | null }>(
      "SELECT root_id AS root FROM review_comments WHERE comment_id = ?",
      commentId,
    )
    .toArray()[0];
  return row?.root ?? undefined;
}

type ThreadRow = {
  readonly rootId: number;
  readonly number: number;
  readonly resolvedAt: number | null;
  readonly resolvedById: number | null;
  readonly resolvedByOwnerId: number | null;
  readonly liveCount: number;
};

function selectThreadRow(
  sql: SqlStorage,
  rootId: number,
): ThreadRow | undefined {
  return sql
    .exec<ThreadRow>(
      "SELECT root_id AS rootId, number, resolved_at AS resolvedAt, resolved_by_id AS resolvedById, " +
        "resolved_by_owner_id AS resolvedByOwnerId, live_count AS liveCount FROM review_threads WHERE root_id = ?",
      rootId,
    )
    .toArray()[0];
}

function updateThread(
  sql: SqlStorage,
  rootId: number,
  resolved: { readonly at: Repo.Millis; readonly by: Repo.Actor } | null,
): void {
  sql
    .exec(
      "UPDATE review_threads SET resolved_at = ?, resolved_by_id = ?, resolved_by_owner_id = ? WHERE root_id = ? RETURNING root_id",
      resolved?.at ?? null,
      resolved?.by.accountId ?? null,
      resolved?.by.ownerId ?? null,
      rootId,
    )
    .toArray();
}

/**
 * One page of a pull's threads, by root, each with its live comments: at most `perThread`, with
 * `more` when the thread has others. The page also ends early, at a thread boundary, once its
 * bodies pass `maxBytes` (one thread always fits), so a page is bounded whatever the comments
 * hold. A thread whose comments are all deleted is left out.
 */
function selectThreads(
  sql: SqlStorage,
  repoId: number,
  number: number,
  after: number,
  limit: number,
  perThread: number,
  maxBytes: number,
  order: Pulls.PageOrder = "asc",
): Repo.Page<Pulls.ReviewThreadVal> {
  const threads = sql
    .exec<ThreadRow>(
      "SELECT root_id AS rootId, number, resolved_at AS resolvedAt, resolved_by_id AS resolvedById, " +
        "resolved_by_owner_id AS resolvedByOwnerId, live_count AS liveCount FROM review_threads WHERE number = ? AND root_id " +
        ORDERED[order].past +
        " ? ORDER BY root_id " +
        ORDERED[order].by +
        " LIMIT ?",
      number,
      pastOf(order, after),
      limit + 1,
    )
    .toArray();
  const items: Pulls.ReviewThreadVal[] = [];
  let bytes = 0;
  let last: number | null = null;
  let cut = threads.length > limit;
  for (const t of threads.slice(0, limit)) {
    const rows = sql
      .exec<ReviewCommentRow>(
        "SELECT " +
          COMMENT_COLUMNS +
          " FROM review_comments WHERE root_id = ? AND deleted_at IS NULL ORDER BY comment_id LIMIT ?",
        t.rootId,
        perThread + 1,
      )
      .toArray();
    const comments = rows.slice(0, perThread);
    const size = comments.reduce(
      (n, c) => n + c.body.length + c.diffHunk.length,
      0,
    );
    if (items.length > 0 && bytes + size > maxBytes) {
      cut = true;
      break;
    }
    bytes += size;
    last = t.rootId;
    const root = selectReviewCommentRow(sql, t.rootId);
    if (comments.length === 0 || root === undefined) continue;
    items.push({
      threadId: t.rootId,
      pull: t.number,
      path: root.path,
      resolved:
        t.resolvedAt === null || t.resolvedById === null
          ? null
          : {
              at: t.resolvedAt,
              by: actorOf(t.resolvedById, t.resolvedByOwnerId),
            },
      outdated: root.line === null,
      comments: comments.map((row) => fromCommentRow(sql, repoId, row)),
      more: rows.length > perThread,
      replies: Math.max(t.liveCount - 1, 0),
    });
  }
  return { items, next: cut && last !== null ? String(last) : null };
}

/** Purge review comments tombstoned before `before`, at most `page`, with their reactions. */
function purgeReviewComments(
  sql: SqlStorage,
  before: Repo.Millis,
  page: number,
): boolean {
  const ids = sql
    .exec<{ commentId: number }>(
      "SELECT comment_id AS commentId FROM review_comments WHERE deleted_at IS NOT NULL AND deleted_at < ? LIMIT ?",
      before,
      page + 1,
    )
    .toArray()
    .map((r) => r.commentId);
  const now = ids.slice(0, page);
  if (now.length > 0) {
    const list = JSON.stringify(now);
    sql
      .exec(
        "DELETE FROM reactions WHERE subject_kind = 'review-comment' AND subject_id IN (SELECT value FROM json_each(?)) RETURNING subject_id",
        list,
      )
      .toArray();
    sql
      .exec(
        "DELETE FROM review_comments WHERE comment_id IN (SELECT value FROM json_each(?)) RETURNING comment_id",
        list,
      )
      .toArray();
  }
  return ids.length > page;
}

// ---- pending reviews (their author's only) ----

function selectPendingReview(
  sql: SqlStorage,
  number: number,
  author: Repo.AccountId,
): PendingReviewRow | undefined {
  return sql
    .exec<PendingReviewRow>(
      "SELECT review_id AS reviewId, number, author_id AS authorId, author_owner_id AS authorOwnerId, body, " +
        "commit_oid AS commitOid, created_at AS createdAt, updated_at AS updatedAt FROM pending_reviews WHERE number = ? AND author_id = ?",
      number,
      author,
    )
    .toArray()[0];
}

function insertPendingReview(
  sql: SqlStorage,
  number: number,
  author: Repo.Actor,
  body: string,
  commitOid: Repo.Oid,
  now: Repo.Millis,
): number {
  const reviewId = nextId(sql, "review");
  sql
    .exec(
      "INSERT INTO pending_reviews (review_id, number, author_id, author_owner_id, body, commit_oid, created_at, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING review_id",
      reviewId,
      number,
      author.accountId,
      author.ownerId,
      body,
      commitOid,
      now,
      now,
    )
    .toArray();
  return reviewId;
}

function updatePendingBody(
  sql: SqlStorage,
  reviewId: number,
  body: string,
  now: Repo.Millis,
): void {
  sql
    .exec(
      "UPDATE pending_reviews SET body = ?, updated_at = ? WHERE review_id = ? RETURNING review_id",
      body,
      now,
      reviewId,
    )
    .toArray();
}

function selectPendingComments(
  sql: SqlStorage,
  reviewId: number,
): Pulls.PendingCommentVal[] {
  return sql
    .exec<PendingCommentRow>(
      "SELECT comment_id AS commentId, review_id AS reviewId, body, path, line, side, start_line AS startLine, " +
        "start_side AS startSide, commit_oid AS commitOid, in_reply_to AS inReplyTo, diff_hunk AS diffHunk " +
        "FROM pending_comments WHERE review_id = ? ORDER BY comment_id",
      reviewId,
    )
    .toArray()
    .map((r) => ({
      commentId: r.commentId,
      path: r.path,
      body: r.body,
      line: r.line,
      side: side(r.side),
      startLine: r.startLine ?? undefined,
      startSide: sideOrNull(r.startSide) ?? undefined,
      diffHunk: r.diffHunk,
      inReplyTo: r.inReplyTo ?? undefined,
    }));
}

/**
 * `author`'s draft comments, by the comment's id or the pending review's, oldest first: as the
 * comments they'll be once submitted, for their author to read by id. Nobody else's is found.
 */
function selectDrafts(
  sql: SqlStorage,
  repoId: number,
  author: Pick<Issues.Acting, "actor" | "relation">,
  by: { readonly commentId: number } | { readonly reviewId: number },
): Pulls.ReviewCommentVal[] {
  const one = "commentId" in by;
  return sql
    .exec<
      PendingCommentRow & {
        readonly number: number;
        readonly createdAt: number;
        readonly updatedAt: number;
      }
    >(
      "SELECT c.comment_id AS commentId, c.review_id AS reviewId, c.body AS body, c.path AS path, c.line AS line, " +
        "c.side AS side, c.start_line AS startLine, c.start_side AS startSide, c.commit_oid AS commitOid, " +
        "c.in_reply_to AS inReplyTo, c.diff_hunk AS diffHunk, c.created_at AS createdAt, " +
        "c.updated_at AS updatedAt, r.number AS number " +
        "FROM pending_comments c JOIN pending_reviews r ON r.review_id = c.review_id WHERE " +
        (one ? "c.comment_id = ?" : "c.review_id = ?") +
        " AND r.author_id = ? ORDER BY c.comment_id",
      one ? by.commentId : by.reviewId,
      author.actor.accountId,
    )
    .toArray()
    .map((r) => ({
      repoId,
      commentId: r.commentId,
      pull: r.number,
      reviewId: r.reviewId,
      author: author.actor,
      authorRelation: author.relation,
      body: r.body,
      path: r.path,
      line: r.line,
      side: side(r.side),
      startLine: r.startLine,
      startSide: sideOrNull(r.startSide),
      commitOid: r.commitOid,
      originalCommitOid: r.commitOid,
      originalLine: r.line,
      originalStartLine: r.startLine,
      diffHunk: r.diffHunk,
      inReplyTo: r.inReplyTo,
      reactions: IssuesSql.noReactions(),
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
      version: String(r.updatedAt),
      // A draft is in no thread anyone resolved.
      threadResolved: false,
    }));
}

/** The pending comments' ids, in order: kept when submitted. */
function selectPendingCommentIds(sql: SqlStorage, reviewId: number): number[] {
  return sql
    .exec<{ commentId: number }>(
      "SELECT comment_id AS commentId FROM pending_comments WHERE review_id = ? ORDER BY comment_id",
      reviewId,
    )
    .toArray()
    .map((r) => r.commentId);
}

/** Change a draft comment's body; whether it's in the review. */
function updatePendingComment(
  sql: SqlStorage,
  reviewId: number,
  commentId: number,
  body: string,
  now: number,
): boolean {
  return (
    sql
      .exec(
        "UPDATE pending_comments SET body = ?, updated_at = ? WHERE comment_id = ? AND review_id = ? RETURNING comment_id",
        body,
        now,
        commentId,
        reviewId,
      )
      .toArray().length > 0
  );
}

/** Remove a draft comment; whether it was in the review. */
function deletePendingComment(
  sql: SqlStorage,
  reviewId: number,
  commentId: number,
): boolean {
  return (
    sql
      .exec(
        "DELETE FROM pending_comments WHERE comment_id = ? AND review_id = ? RETURNING comment_id",
        commentId,
        reviewId,
      )
      .toArray().length > 0
  );
}

function insertPendingComment(
  sql: SqlStorage,
  reviewId: number,
  c: Pulls.ReviewCommentCreate,
  commitOid: Repo.Oid,
  now: Repo.Millis,
): number {
  const commentId = nextId(sql, "review-comment");
  sql
    .exec(
      "INSERT INTO pending_comments (comment_id, review_id, body, path, line, side, start_line, start_side, commit_oid, " +
        "in_reply_to, diff_hunk, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING comment_id",
      commentId,
      reviewId,
      c.body,
      c.path,
      c.line,
      c.side ?? "RIGHT",
      c.startLine ?? null,
      c.startSide ?? null,
      commitOid,
      c.inReplyTo ?? null,
      c.diffHunk ?? "",
      now,
      now,
    )
    .toArray();
  return commentId;
}

/** Remove a pending review and its comments (submitted or discarded). */
function deletePendingReview(sql: SqlStorage, reviewId: number): void {
  sql
    .exec(
      "DELETE FROM pending_comments WHERE review_id = ? RETURNING comment_id",
      reviewId,
    )
    .toArray();
  sql
    .exec(
      "DELETE FROM pending_reviews WHERE review_id = ? RETURNING review_id",
      reviewId,
    )
    .toArray();
}

// ---- sessions and forks ----

/**
 * The pull's newest sessions (at most ProvenanceSql.MAX_PULL_SESSIONS, which its writes also keep
 * it to), oldest of them first. Bounded here too, so the read never grows with the pull's history.
 */
function selectSessions(sql: SqlStorage, number: number): Pulls.Session[] {
  return sql
    .exec<{ sessionId: string; agentId: number; attachedAt: number }>(
      "SELECT sessionId, agentId, attachedAt FROM (" +
        "SELECT session_id AS sessionId, agent_id AS agentId, attached_at AS attachedAt FROM pull_sessions " +
        "WHERE number = ? ORDER BY attached_at DESC, session_id DESC LIMIT ?) " +
        "ORDER BY attachedAt, sessionId",
      number,
      ProvenanceSql.MAX_PULL_SESSIONS,
    )
    .toArray();
}

/** The pulls into other repositories that this fork's branch `ref` heads. */
function selectOutgoing(
  sql: SqlStorage,
  ref: string,
  limit: number,
): { readonly baseRepoId: number; readonly number: number }[] {
  return sql
    .exec<{ baseRepoId: number; number: number }>(
      "SELECT base_repo_id AS baseRepoId, number FROM pull_outgoing WHERE ref = ? ORDER BY base_repo_id, number LIMIT ?",
      ref,
      limit,
    )
    .toArray();
}

function insertOutgoing(
  sql: SqlStorage,
  ref: string,
  baseRepoId: number,
  number: number,
): void {
  sql
    .exec(
      "INSERT OR REPLACE INTO pull_outgoing (ref, base_repo_id, number) VALUES (?, ?, ?) RETURNING number",
      ref,
      baseRepoId,
      number,
    )
    .toArray();
}

function deleteOutgoing(
  sql: SqlStorage,
  baseRepoId: number,
  number: number,
): void {
  sql
    .exec(
      "DELETE FROM pull_outgoing WHERE base_repo_id = ? AND number = ? RETURNING number",
      baseRepoId,
      number,
    )
    .toArray();
}

// ---- the retention sweep's mark ----

/** Set the sweep's mark to `due` if it's unset; whether it was (the caller then enqueues pulls/sweep). */
function armSweep(sql: SqlStorage, due: number): boolean {
  return (
    sql
      .exec(
        "UPDATE pulls_sweep SET due = ? WHERE one = 1 AND due IS NULL RETURNING due",
        due,
      )
      .toArray().length > 0
  );
}

/** Set the mark to the next due time, or clear it (null). */
function setSweepDue(sql: SqlStorage, due: number | null): void {
  sql
    .exec("UPDATE pulls_sweep SET due = ? WHERE one = 1 RETURNING due", due)
    .toArray();
}

/**
 * When the next kept version expires, or null. Every tombstone has a version of the same time, so
 * this is when the next tombstone is due too.
 */
function selectNextSweepDue(sql: SqlStorage): number | null {
  return sql
    .exec<{ due: number | null }>(
      "SELECT MIN(kept_until) AS due FROM pulls_versions",
    )
    .one().due;
}

export type {
  MergedAs,
  PullRow,
  ReviewRow,
  ReviewCommentRow,
  PendingReviewRow,
  ThreadRow,
  PullInsert as Insert,
  PullUpdate as Update,
  ReviewInsert,
  ReviewCommentInsert,
  Reviewers,
};
/** Whether a pull request's head or merge is `oid`: what its page shows (pulls_head_oid, pulls_merged_oid). */
function selectShows(sql: SqlStorage, oid: string): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM pulls WHERE head_oid = ? UNION ALL SELECT 1 FROM pulls WHERE merged_oid = ? LIMIT 1",
        oid,
        oid,
      )
      .toArray().length > 0
  );
}

/** A pull merged by one of `oids`: its number, merger and body (pulls_merged_oid). */
type MergedByRow = {
  readonly number: number;
  readonly mergedOid: string;
  readonly mergedById: number;
  readonly mergedByOwnerId: number | null;
  readonly body: string | null;
  /** How it merged ("merge", "squash", "rebase"): a squash's own commits never reach the branch. */
  readonly mergeMethod: string | null;
  /** Its head as it merged: where a squash's own commits are walked from. */
  readonly headOid: string;
};

function selectMergedBy(
  sql: SqlStorage,
  oids: readonly string[],
): MergedByRow[] {
  return sql
    .exec<MergedByRow>(
      "SELECT p.number, p.merged_oid AS mergedOid, p.merged_by_id AS mergedById, " +
        "p.merged_by_owner_id AS mergedByOwnerId, i.body, p.merge_method AS mergeMethod, p.head_oid AS headOid " +
        "FROM pulls p JOIN issues i ON i.number = p.number " +
        "WHERE p.merged_oid IN (SELECT value FROM json_each(?)) AND p.merged_by_id IS NOT NULL",
      JSON.stringify(oids),
    )
    .toArray();
}

/**
 * What the pull requests keep reachable (reclaim's roots, packs/reclaim-ops.ts): each one's head
 * and base, and the commit a merge made, until a removal lets go of them (let_go_at). A head from a
 * fork is the base's only copy once merged. And a fork head stored here (fork_pull_heads): the last
 * stored, until the transaction that lists the next one's pack, which leaves out what it reaches.
 * SELECTs of `oid` that reclaim runs inside its own SQL.
 */
const rootsWhere = (which: string): readonly string[] => [
  `SELECT rowid AS k, head_oid AS oid FROM pulls WHERE let_go_at IS NULL AND ${which}`,
  `SELECT rowid AS k, base_oid AS oid FROM pulls WHERE let_go_at IS NULL AND ${which}`,
  `SELECT rowid AS k, merged_oid AS oid FROM pulls WHERE merged_oid IS NOT NULL AND let_go_at IS NULL AND ${which}`,
];
/** The stored fork heads (fork_pull_heads) of the pulls `which` says. */
const heldWhere = (which: string): string =>
  `SELECT h.rowid AS k, h.held_oid AS oid FROM fork_pull_heads h JOIN pulls ON pulls.number = h.number WHERE h.held_oid IS NOT NULL AND pulls.let_go_at IS NULL AND ${which}`;
/**
 * Every stored fork head is a root, without asking its pull: letting go of a pull deletes its row in
 * the same transaction (letGo), and no copy stores one after (forks-copy.ts). So this reads one
 * table, and that table's triggers log all there is to it (migrations/fork-pull-heads).
 */
const ROOTS: readonly string[] = [
  ...rootsWhere("true"),
  "SELECT rowid AS k, held_oid AS oid FROM fork_pull_heads WHERE held_oid IS NOT NULL",
];

/**
 * ROOTS in two, for removing a commit for good (packs/holders.ts): what open pulls keep, which only
 * a person can clear, and what closed and merged ones do. One is the other's exact opposite, so no
 * pull is in neither.
 */
const OPEN =
  "merged_at IS NULL AND EXISTS (SELECT 1 FROM issues i WHERE i.number = pulls.number AND i.state = 'open')";
const OPEN_ROOTS: readonly string[] = [
  ...rootsWhere(`(${OPEN})`),
  heldWhere(`(${OPEN})`),
];
const DONE_ROOTS: readonly string[] = [
  ...rootsWhere(`NOT (${OPEN})`),
  heldWhere(`NOT (${OPEN})`),
];

/**
 * The pulls, open or done (closed or merged) as `which` says, whose head, base, merge or stored fork head is one of
 * `oids` (a JSON array, at most a few hundred), by number, with the one it is. Those let go of
 * already are left out: they hold nothing. One scan.
 */
function selectPullsAt(
  sql: SqlStorage,
  oids: string,
  which: "open" | "done",
): { readonly number: number; readonly oid: string }[] {
  return sql
    .exec<{ number: number; oid: string }>(
      `SELECT number, CASE WHEN head_oid IN (SELECT value FROM json_each(?1)) THEN head_oid WHEN base_oid IN (SELECT value FROM json_each(?1)) THEN base_oid WHEN merged_oid IN (SELECT value FROM json_each(?1)) THEN merged_oid ELSE (SELECT h.held_oid FROM fork_pull_heads h WHERE h.number = pulls.number) END AS oid FROM pulls WHERE let_go_at IS NULL AND ${which === "open" ? `(${OPEN})` : `NOT (${OPEN})`} AND (head_oid IN (SELECT value FROM json_each(?1)) OR base_oid IN (SELECT value FROM json_each(?1)) OR merged_oid IN (SELECT value FROM json_each(?1)) OR number IN (SELECT h.number FROM fork_pull_heads h WHERE h.held_oid IN (SELECT value FROM json_each(?1)))) ORDER BY number`,
      oids,
    )
    .toArray();
}

/**
 * The commits review comments were made on that still carry diff text (a hunk), for removing a
 * commit for good (packs/removal-ops.ts): a hunk of a commit that descends from it may quote it.
 * SELECTs of `oid` run inside packs' SQL, as ROOTS are; never roots for reclaim.
 */
const COMMENT_ROOTS: readonly string[] = [
  "SELECT rowid AS k, original_commit_oid AS oid FROM review_comments WHERE diff_hunk != ''",
  "SELECT rowid AS k, commit_oid AS oid FROM review_comments WHERE diff_hunk != ''",
  "SELECT rowid AS k, commit_oid AS oid FROM pending_comments WHERE diff_hunk != ''",
];

/** Whether any comment still carries a hunk: COMMENT_ROOTS has a root. */
function hasCommentRoots(sql: SqlStorage): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM review_comments WHERE diff_hunk != '' UNION ALL SELECT 1 FROM pending_comments WHERE diff_hunk != '' LIMIT 1",
      )
      .toArray().length > 0
  );
}

/**
 * Clear the hunks of the comments made on any of `oids` (a JSON array, at most a few hundred): their
 * commits descend from one removed for good. → how many comments.
 */
function clearHunksAt(sql: SqlStorage, oids: string): number {
  return (
    sql.exec(
      "UPDATE review_comments SET diff_hunk = '' WHERE diff_hunk != '' AND (original_commit_oid IN (SELECT value FROM json_each(?1)) OR commit_oid IN (SELECT value FROM json_each(?1)))",
      oids,
    ).rowsWritten +
    sql.exec(
      "UPDATE pending_comments SET diff_hunk = '' WHERE diff_hunk != '' AND commit_oid IN (SELECT value FROM json_each(?1))",
      oids,
    ).rowsWritten
  );
}

/** How many comments with a hunk were made on any of `oids` (a JSON array). */
function countHunksAt(sql: SqlStorage, oids: string): number {
  return sql
    .exec<{ n: number }>(
      "SELECT (SELECT count(*) FROM review_comments WHERE diff_hunk != '' AND (original_commit_oid IN (SELECT value FROM json_each(?1)) OR commit_oid IN (SELECT value FROM json_each(?1)))) + (SELECT count(*) FROM pending_comments WHERE diff_hunk != '' AND commit_oid IN (SELECT value FROM json_each(?1))) AS n",
      oids,
    )
    .one().n;
}

/** Whether a removal let go of pull `number`'s commits: it can't be reopened then. */
function isLetGo(sql: SqlStorage, number: number): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM pulls WHERE number = ? AND let_go_at IS NOT NULL",
        number,
      )
      .toArray().length > 0
  );
}

/**
 * A removal lets go of closed or merged pull `number`'s commits, at `at`: it keeps none reachable
 * from now on, and the copies of its diff go, its review comments' and pending comments' hunks and
 * the discarded pending reviews kept for restoring. → the kept versions' bytes it freed, which come
 * off the repository's stored bytes; null if it isn't one (open, or let go already). In the
 * caller's transaction.
 */
function letGo(sql: SqlStorage, number: number, at: number): number | null {
  const done =
    sql.exec(
      `UPDATE pulls SET let_go_at = ? WHERE number = ? AND let_go_at IS NULL AND NOT (${OPEN})`,
      at,
      number,
    ).rowsWritten > 0;
  if (!done) return null;
  ForksSql.dropPullHead(sql, number);
  sql.exec(
    "UPDATE review_comments SET diff_hunk = '' WHERE number = ? AND diff_hunk != ''",
    number,
  );
  sql.exec(
    "UPDATE pending_comments SET diff_hunk = '' WHERE diff_hunk != '' AND review_id IN (SELECT review_id FROM pending_reviews WHERE number = ?)",
    number,
  );
  return sql
    .exec<{ bytes: number }>(
      "DELETE FROM pulls_versions WHERE thing_id LIKE 'pending/%' AND json_extract(prior, '$.number') = ? RETURNING bytes",
      number,
    )
    .toArray()
    .reduce((n, r) => n + r.bytes, 0);
}

/** The newest pulls' heads, at most `limit`; not a let-go pull's, which is gone. */
function selectHeads(sql: SqlStorage, limit: number): Repo.Oid[] {
  return sql
    .exec<{ oid: string }>(
      "SELECT head_oid AS oid FROM pulls WHERE let_go_at IS NULL ORDER BY number DESC LIMIT ?",
      limit,
    )
    .toArray()
    .map((r) => r.oid);
}

/** The open pulls whose head has `oid`'s code, by number, at most `limit` (the pulls_code_oid index). */
function selectOpenAtHead(
  sql: SqlStorage,
  oid: Repo.Oid,
  limit: number,
): number[] {
  return sql
    .exec<{ number: number }>(
      "SELECT p.number FROM pulls p JOIN issues i ON i.number = p.number " +
        "WHERE p.code_oid = ? AND p.merged_at IS NULL AND i.state = 'open' ORDER BY p.number LIMIT ?",
      ProvenanceSql.codeOf(sql, oid),
      limit,
    )
    .toArray()
    .map((r) => r.number);
}

/**
 * Each reviewer's standing review, built again from the reviews a restore brought (pulls/0006's own
 * query): an export leaves review_verdicts out as derived. Into an empty table.
 */
function rebuildVerdicts(sql: SqlStorage): void {
  sql.exec(
    "INSERT INTO review_verdicts (number, author_id, review_id) SELECT number, author_id, " +
      "COALESCE(MAX(CASE WHEN state <> 'COMMENTED' THEN review_id END), MAX(review_id)) " +
      "FROM reviews GROUP BY number, author_id",
  );
}

export {
  rebuildVerdicts,
  selectOpenRequestsOf,
  selectOpenRequestsOn,
  selectShows,
  countReviewComments,
  ROOTS,
  OPEN_ROOTS,
  selectPullsAt,
  letGo,
  isLetGo,
  COMMENT_ROOTS,
  hasCommentRoots,
  clearHunksAt,
  countHunksAt,
  DONE_ROOTS,
  selectHeads,
  selectDrafts,
  selectOpenAtHead,
  selectMergedBy,
  selectLatestVerdicts,
  selectCommenters,
  selectRevision,
  pullsMigrations as migrations,
  armSweep,
  setSweepDue,
  selectNextSweepDue,
  VERSIONS_TABLE,
  nextId,
  insertPull as insert,
  followHead,
  selectOpenProposal,
  selectAct,
  updatePull as update,
  selectPullRow as selectRow,
  headGoneWhy,
  selectPull as select,
  selectPulls as list,
  selectOpenPullsWithHead,
  selectPullsHeadedIn,
  selectGoneHeadedIn,
  markHeadKept,
  clearHeadKept,
  selectOpenPullsForHeads,
  selectProposedAt,
  selectCommitPulls,
  selectMergedAs,
  selectMergedInto,
  selectMergedWithHead,
  insertRevision,
  selectLastPushAt,
  selectReviewers,
  countReviewers,
  insertReviewer,
  selectRequested,
  deleteReviewer,
  insertReview,
  selectReviewRow,
  selectReviews,
  selectReviewerVerdicts,
  selectReview,
  selectDraft,
  MAX_VERDICTS,
  verdictsFull,
  selectVerdicts,
  selectPusher,
  countUnresolvedThreads,
  selectStanding,
  selectStaleApprovals,
  wasDismissedByGithost,
  baseChangedSince,
  selectHeadAct,
  selectRevisionOf,
  updateReview,
  selectLastSpoke,
  selectSpeakers,
  insertReviewComment,
  selectReviewCommentRow,
  selectReviewComment,
  selectKeptReviewComment,
  selectReviewCommentsOf,
  selectRepoReviewComments,
  selectReviewComments,
  updateReviewCommentBody,
  markReviewCommentDeleted,
  outdateComments,
  outdateCommentsBefore,
  selectThreadRoot,
  selectThreadRow,
  updateThread,
  selectThreads,
  purgeReviewComments,
  selectPendingReview,
  insertPendingReview,
  updatePendingBody,
  selectPendingComments,
  selectPendingCommentIds,
  insertPendingComment,
  updatePendingComment,
  deletePendingComment,
  deletePendingReview,
  selectSessions,
  selectOutgoing,
  insertOutgoing,
  deleteOutgoing,
  fromReviewRow,
};
