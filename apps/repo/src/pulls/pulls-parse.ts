// The pulls aspect's request parsing, on the issues aspect's field readers. Branches arrive
// resolved to oids (the front reads this repository's refs, or a fork's through its own route), and
// people as account ids.
import * as Parse from "../issues/issues-parse.ts";
import * as IssuesReach from "../issues/issues-reach.ts";
import type * as Issues from "../issues/issues.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Pulls from "./pulls.ts";
import { MAX_REVIEW_COMMENTS } from "./pulls.ts";

const OID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

function oid(v: unknown, field: string): Repo.Oid {
  const s = Parse.str(v, field);
  return OID.test(s) ? s : Parse.contract(field + " must be a full object id");
}

/** A branch as POST /pulls and PATCH /pulls/:n name it: `oid` is optional for this repository's own (Pulls.BranchAsked). */
function branchAsked(v: unknown, field: string): Pulls.BranchAsked {
  const b = Parse.record(v);
  return {
    // A branch name, as main's str capped head and base: at most 1,000 characters.
    ref: Parse.within(
      Parse.str(b["ref"], field + ".ref"),
      field + ".ref",
      1000,
    ),
    oid: b["oid"] === undefined ? undefined : oid(b["oid"], field + ".oid"),
    repoId: Parse.id(b["repoId"], field + ".repoId"),
  };
}

const VERDICTS: readonly Pulls.ReviewVerdict[] = [
  "APPROVE",
  "REQUEST_CHANGES",
  "COMMENT",
];
const SIDES: readonly Pulls.DiffSide[] = ["LEFT", "RIGHT"];

/** POST /pulls. */
function parsePullOpen(body: unknown): {
  readonly create: Pulls.Create;
  readonly mentions: readonly Repo.AccountId[];
  readonly teams: readonly string[];
} {
  const b = Parse.record(body);
  return {
    create: {
      title: Parse.str(b["title"], "title"),
      body: Parse.optStr(b["body"], "body"),
      head: branchAsked(b["head"], "head"),
      base: branchAsked(b["base"], "base"),
      draft: Parse.optBool(b["draft"], "draft"),
      maintainerCanModify: Parse.optBool(
        b["maintainerCanModify"],
        "maintainerCanModify",
      ),
    },
    mentions: Parse.mentionIds(b["mentions"], "mentions") ?? [],
    teams: Parse.teamSlugs(b),
  };
}

/** PATCH /pulls/:n. */
function parsePullPatch(body: unknown): {
  readonly patch: Pulls.Patch;
  readonly mentions: readonly Repo.AccountId[];
  readonly teams: readonly string[];
} {
  const b = Parse.record(body);
  return {
    patch: {
      title: Parse.optStr(b["title"], "title"),
      body: Parse.optStr(b["body"], "body"),
      state: Parse.optOneOf(["open", "closed"], b["state"], "state"),
      base:
        b["base"] === undefined ? undefined : branchAsked(b["base"], "base"),
      draft: Parse.optBool(b["draft"], "draft"),
      maintainerCanModify: Parse.optBool(
        b["maintainerCanModify"],
        "maintainerCanModify",
      ),
    },
    mentions: Parse.mentionIds(b["mentions"], "mentions") ?? [],
    teams: Parse.teamSlugs(b),
  };
}

/** POST/DELETE /pulls/:n/requested_reviewers. */
function parseReviewers(body: unknown): {
  readonly accounts: readonly Repo.AccountId[];
  readonly teams: readonly number[];
} {
  const b = Parse.record(body);
  return {
    accounts: Parse.optIds(b["reviewers"], "reviewers") ?? [],
    teams: Parse.optIds(b["teams"], "teams") ?? [],
  };
}

function lineComment(v: unknown, field: string): Pulls.ReviewCommentCreate {
  const c = Parse.record(v);
  const inReplyTo = Parse.optId(c["inReplyTo"], field + ".inReplyTo");
  // A reply takes its parent's place (the op reads it), so it may leave path and line out.
  const reply = inReplyTo !== undefined;
  return {
    path: reply
      ? Parse.within(
          Parse.optStr(c["path"], field + ".path") ?? "",
          field + ".path",
          Parse.MAX_PATH,
        )
      : Parse.within(
          Parse.str(c["path"], field + ".path"),
          field + ".path",
          Parse.MAX_PATH,
        ),
    body: Parse.str(c["body"], field + ".body"),
    line: reply
      ? (Parse.optId(c["line"], field + ".line") ?? 1)
      : Parse.id(c["line"], field + ".line"),
    side: Parse.optOneOf(SIDES, c["side"], field + ".side"),
    startLine: Parse.optId(c["startLine"], field + ".startLine"),
    startSide: Parse.optOneOf(SIDES, c["startSide"], field + ".startSide"),
    diffHunk: Parse.within(
      Parse.optStr(c["diffHunk"], field + ".diffHunk"),
      field + ".diffHunk",
      Parse.MAX_TEXT,
    ),
    commitOid:
      c["commitOid"] === undefined
        ? undefined
        : oid(c["commitOid"], field + ".commitOid"),
    inReplyTo,
    mentions: Parse.mentionIds(c["mentions"], field + ".mentions"),
    mentionedTeams: Parse.teamSlugs(c),
    reach: IssuesReach.parseReach(c["reach"]),
  };
}

/** POST /pulls/:n/comments and …/reviews/pending/comments. */
function parseLineComment(body: unknown): Pulls.ReviewCommentCreate {
  return lineComment(body, "comment");
}

/**
 * POST /pulls/:n/reviews/pending/comments: one comment, or `{comments: [...], review?}`, 1 to 100
 * of them, to the pending review `review` if it's given.
 */
function parsePendingComments(body: unknown): {
  readonly comments: readonly Pulls.ReviewCommentCreate[];
  readonly reviewId: number | undefined;
} {
  const b = Parse.record(body);
  const comments = b["comments"];
  if (comments === undefined)
    return { comments: [lineComment(body, "comment")], reviewId: undefined };
  const review = b["review"];
  if (
    review !== undefined &&
    (typeof review !== "number" || !Number.isSafeInteger(review) || review < 1)
  )
    return Parse.contract("review must be a review id");
  if (
    !Array.isArray(comments) ||
    comments.length === 0 ||
    comments.length > MAX_REVIEW_COMMENTS
  )
    return Parse.contract(
      "comments must be 1 to " + String(MAX_REVIEW_COMMENTS) + " line comments",
    );
  return {
    comments: comments.map((c: unknown, i) =>
      lineComment(c, "comments[" + String(i) + "]"),
    ),
    reviewId: review,
  };
}

/** POST /pulls/:n/reviews. */
function parseReview(body: unknown): Pulls.ReviewCreate {
  const b = Parse.record(body);
  const comments = b["comments"];
  if (comments !== undefined && !Array.isArray(comments))
    return Parse.contract("comments must be an array");
  return {
    event: Parse.optOneOf(VERDICTS, b["event"], "event"),
    body: Parse.optStr(b["body"], "body"),
    commitOid:
      b["commitOid"] === undefined
        ? undefined
        : oid(b["commitOid"], "commitOid"),
    comments: comments?.map((c: unknown, i) =>
      lineComment(c, "comments[" + String(i) + "]"),
    ),
    teams: Parse.optIds(b["teams"], "teams"),
    mentions: Parse.mentionIds(b["mentions"], "mentions"),
    mentionedTeams: Parse.teamSlugs(b),
    reach: IssuesReach.parseReach(b["reach"]),
  };
}

/** POST /pulls/:n/reviews/pending/events. */
function parseSubmit(body: unknown): {
  readonly event: Pulls.ReviewVerdict;
  readonly body: string | undefined;
  /** What the whole review mentions, and how they hear it: asked at submit, not per draft. */
  readonly mentions: readonly Repo.AccountId[];
  readonly teams: readonly string[];
  readonly reach: Issues.ReachChoices;
} {
  const b = Parse.record(body);
  return {
    event: Parse.oneOf(VERDICTS, b["event"], "event"),
    body: Parse.optStr(b["body"], "body"),
    mentions: Parse.mentionIds(b["mentions"], "mentions") ?? [],
    teams: Parse.teamSlugs(b),
    reach: IssuesReach.parseReach(b["reach"]),
  };
}

function parseDismissal(body: unknown): string {
  return Parse.within(
    Parse.str(Parse.record(body)["message"], "message"),
    "message",
    Parse.MAX_TEXT,
  );
}

function parseResolution(body: unknown): boolean {
  return Parse.bool(Parse.record(body)["resolved"], "resolved");
}

/** GET /pulls's query. A head branch is this repository's unless `head_repo` names a fork. */
function parsePullQuery(url: URL, repoId: number): Pulls.Query {
  const q = url.searchParams;
  const headRef = q.get("head_ref");
  return {
    state: Parse.queryOneOf(url, "state", ["open", "closed", "all"]),
    head:
      headRef === null
        ? undefined
        : {
            repoId: Parse.queryInt(url, "head_repo") ?? repoId,
            ref: headRef,
          },
    base: q.get("base") ?? undefined,
    sort: Parse.queryOneOf(url, "sort", ["created", "updated"]),
    direction: Parse.queryOneOf(url, "direction", ["asc", "desc"]),
    cursor: q.get("cursor") ?? undefined,
  };
}

export {
  oid,
  parsePullOpen,
  parsePullPatch,
  parseReviewers,
  parseLineComment,
  parsePendingComments,
  parseReview,
  parseSubmit,
  parseDismissal,
  parseResolution,
  parsePullQuery,
};
