// What each field costs in route calls, for the static plan (plan.ts) and the resolvers
// (resolvers.ts), which must agree: a resolver loads only what its field names here.
//
// A *source* is one /api/v3 route call (dispatch.ts). Its cost is that route's worst case in
// Durable Object and engine calls past authorize(): the audits' measured ceiling minus the
// router's authorize() (3), from tests/api/audit.ts (collab), tests/api/ci.ts (CI) and
// tests/api/budget.ts (platform). tests/api/graphql.ts checks that every request's measured
// subrequests stay within its plan, so a ceiling that grows shows up there.
//
// An object carries *levels* of data from the field that made it (PROVIDES). A field that needs a
// level its object lacks (NEEDS) loads it with that level's source, once per object. A field
// that always makes its own call (CALLS) costs its source each time it is selected (per object).

export interface Source {
  name: string;
  /** Worst-case subrequests past authorize(). */
  cost: number;
  /** The route, for the docs and the audit table. */
  route: string;
  /** One call serves every object in a list. */
  batch: boolean;
}

const S = (name: string, cost: number, route: string): Source => ({
  name,
  cost,
  route,
  batch: false,
});

export const SOURCE: Record<string, Source> = {
  // Platform (tests/api/budget.ts): GET repo 6 = authorize 3 + accessInfo, summary, and a one-time owner id backfill (2).
  repo: S("repo", 3, "GET /repos/{o}/{r}"),
  // Collab (tests/api/audit.ts).
  issue: S("issue", 1, "GET /repos/{o}/{r}/issues/{n}"),
  pull: S("pull", 7, "GET /repos/{o}/{r}/pulls/{n}/view"),
  issueList: S("issueList", 1, "GET /repos/{o}/{r}/issues"),
  pullList: S("pullList", 1, "GET /repos/{o}/{r}/pulls"),
  comments: S("comments", 1, "GET /repos/{o}/{r}/issues/{n}/comments"),
  // One call per base branch, whichever check contexts ask (memoized): batched over the list.
  reviewsPage: S("reviewsPage", 1, "GET /repos/{o}/{r}/pulls/{n}/reviews"),
  rules: {
    ...S("rules", 1, "GET /repos/{o}/{r}/rules/branches/{b}"),
    batch: true,
  },
  // CI (tests/api/ci.ts): the rollup 4, authorize 3 + one Repo.ci call (counts over every check
  // and status, and the page of contexts the request's cursor asks for).
  checks: S("checks", 1, "GET /repos/{o}/{r}/commits/{sha}/rollup"),
  // Mutations.
  createRepository: S("createRepository", 4, "POST /user/repos"), // 5 = authenticate 1 + 4
  createIssue: S("createIssue", 3, "POST /repos/{o}/{r}/issues"),
  // The write and the comment read back (an issue file's number, missing from the database, then
  // goes through its conversation: not what gh's addComment plans for).
  addComment: S("addComment", 2, "POST /repos/{o}/{r}/issues/{n}/comments"),
  closeIssue: S("closeIssue", 4, "PATCH /repos/{o}/{r}/issues/{n}"),
  reopenIssue: S("reopenIssue", 4, "PATCH /repos/{o}/{r}/issues/{n}"),
  closePullRequest: S("closePullRequest", 4, "PATCH /repos/{o}/{r}/pulls/{n}"),
  // From a branch here: 6 = authorize 3 + state, the open, the re-read.
  createPullRequest: S("createPullRequest", 3, "POST /repos/{o}/{r}/pulls"),
  // From a fork's branch (headRepositoryId another repository's): POST …/pulls' fork path, 10 with
  // authorize (tests/api/audit.ts "POST {v3}/pulls"); the route authorizes the fork itself.
  createForkPullRequest: S(
    "createForkPullRequest",
    7,
    "POST /repos/{o}/{r}/pulls (head owner:branch)",
  ),
  addPullRequestReview: S(
    "addPullRequestReview",
    5,
    "POST /repos/{o}/{r}/pulls/{n}/reviews",
  ),
  // Push hooks (pulls/merge.ts): a Loader call and, on a cold isolate, the code's Repo DO call: +2.
  mergePullRequest: S(
    "mergePullRequest",
    7,
    "PUT /repos/{o}/{r}/pulls/{n}/merge",
  ),
  enablePullRequestAutoMerge: S(
    "enablePullRequestAutoMerge",
    4,
    "PUT /repos/{o}/{r}/pulls/{n}/auto-merge",
  ),
  disablePullRequestAutoMerge: S(
    "disablePullRequestAutoMerge",
    2,
    "DELETE /repos/{o}/{r}/pulls/{n}/auto-merge",
  ),
  // The merge queue (pulls/routes.ts): each the pull 1 and the Repo DO 1 past authorize.
  enqueuePullRequest: S(
    "enqueuePullRequest",
    2,
    "PUT /repos/{o}/{r}/pulls/{n}/queue",
  ),
  dequeuePullRequest: S(
    "dequeuePullRequest",
    2,
    "DELETE /repos/{o}/{r}/pulls/{n}/queue",
  ),
  mergeQueue: S("mergeQueue", 1, "GET /repos/{o}/{r}/merge-queue?branch="),
};

/** Levels: `policy` (authorize's access table), `repo`, `issue` (an issue's or a PR's issue part), `pullBase` (a PR as lists give it), `pull` (as GET pull gives it). */
const LEVEL_SOURCE: Record<string, string> = {
  repo: "repo",
  issue: "issue",
  pullBase: "pull",
  pull: "pull",
  mergeQueue: "mergeQueue",
};

/** Levels a field's object(s) carry. */
export const PROVIDES: Record<string, string[]> = {
  "Query.repository": ["policy"],
  "Repository.issue": ["issue"],
  "Repository.issueOrPullRequest": ["issue"],
  "Repository.pullRequest": ["issue", "pullBase", "pull", "prView"],
  "Repository.issues": ["issue"],
  "Repository.pullRequests": ["issue", "pullBase"],
  "Issue.repository": ["policy"],
  // Always empty or null here (githost has no sub-issues, dependencies or parents): nothing to load.
  "Issue.subIssues": ["issue", "policy", "repo"],
  "Issue.blockedBy": ["issue", "policy", "repo"],
  "Issue.blocking": ["issue", "policy", "repo"],
  "Issue.parent": ["issue", "policy", "repo"],
  "Repository.parent": ["policy", "repo"], // forks are created over REST; parent is null here
  "PullRequest.repository": ["policy"],
  "PullRequest.headRepository": ["policy", "repo"],
  "PullRequest.commits": ["prHead"],
  "CreateRepositoryPayload.repository": ["policy", "repo"],
  "CreateIssuePayload.issue": ["issue"],
  "CloseIssuePayload.issue": ["issue"],
  "ReopenIssuePayload.issue": ["issue"],
  "CreatePullRequestPayload.pullRequest": ["issue", "pullBase"],
  "ClosePullRequestPayload.pullRequest": ["issue", "pullBase"],
};

const fields = (type: string, names: string, level: string) =>
  Object.fromEntries(
    names
      .split(/\s+/)
      .filter(Boolean)
      .map((n) => [`${type}.${n}`, level]),
  );

const SHARED =
  "databaseId title body state closed closedAt createdAt updatedAt author authorAssociation locked milestone assignees labels reactionGroups viewerDidAuthor";

/** The level a field needs from its object (absent: free with the object). */
export const NEEDS: Record<string, string> = {
  ...fields(
    "Repository",
    "description defaultBranchRef createdAt pushedAt updatedAt owner",
    "repo",
  ),
  ...fields("Issue", `${SHARED} stateReason comments`, "issue"),
  ...fields("PullRequest", `${SHARED} comments`, "issue"),
  ...fields(
    "PullRequest",
    "merged mergedAt mergedBy isDraft maintainerCanModify baseRefName headRefName headRefOid baseRefOid isCrossRepository headRepository headRepositoryOwner autoMergeRequest isInMergeQueue isMergeQueueEnabled mergeQueue mergeQueueEntry",
    "pullBase",
  ),
  ...fields("MergeQueue", "configuration entries", "mergeQueue"),
  ...fields(
    "PullRequest",
    "mergeable mergeStateStatus additions deletions changedFiles commits reviewRequests reviews latestReviews reviewDecision",
    "pull",
  ),
};

/** Fields that make their own call each time (per object). */
export const CALLS: Record<string, string> = {
  "Repository.issue": "issue",
  "Repository.issueOrPullRequest": "issue",
  "Repository.pullRequest": "pull",
  "Repository.issues": "issueList",
  "Repository.pullRequests": "pullList",
  "Issue.comments": "comments",
  "PullRequest.comments": "comments",
  "Commit.statusCheckRollup": "checks",
  "CheckRun.isRequired": "rules",
  "StatusContext.isRequired": "rules",
  "Mutation.createRepository": "createRepository",
  "Mutation.createIssue": "createIssue",
  "Mutation.addComment": "addComment",
  "Mutation.closeIssue": "closeIssue",
  "Mutation.reopenIssue": "reopenIssue",
  "Mutation.closePullRequest": "closePullRequest",
  "Mutation.createPullRequest": "createPullRequest",
  "Mutation.addPullRequestReview": "addPullRequestReview",
  "Mutation.mergePullRequest": "mergePullRequest",
  "Mutation.enablePullRequestAutoMerge": "enablePullRequestAutoMerge",
  "Mutation.disablePullRequestAutoMerge": "disablePullRequestAutoMerge",
  "Mutation.enqueuePullRequest": "enqueuePullRequest",
  "Mutation.dequeuePullRequest": "dequeuePullRequest",
};

/** The source that loads `level` on an object of `type` (a pull request loads every level from its page). */
export const levelSource = (
  type: string,
  level: string,
): Source | undefined => {
  const name =
    type === "PullRequest" && level !== "repo" ? "pull" : LEVEL_SOURCE[level];
  return name === undefined ? undefined : SOURCE[name];
};

/** Fields that make a call of their own only when given `after` (past what their level carries). */
export const CALLS_AFTER: Record<string, string> = {
  "PullRequest.reviews": "reviewsPage",
  "PullRequest.comments": "comments",
};

/**
 * Calls a level makes unneeded: a pull request's head commit (`commits(last: 1)`, the only commit
 * PullRequest.commits gives) has its checks and its base's required contexts in the pull's view.
 */
export const FREE_WITH: Record<string, string> = {
  // A pull request asked for by number: its comments come with its view (past 100: CALLS_AFTER).
  // Reached otherwise (issueOrPullRequest, a payload), they're GET …/issues/:n/comments.
  "PullRequest.comments": "prView",
  "Commit.statusCheckRollup": "prHead",
  "CheckRun.isRequired": "prHead",
  "StatusContext.isRequired": "prHead",
};

/** Levels every descendant keeps (a head commit's rollup, its contexts, their isRequired). */
export const STICKY = ["prHead"];

/** Levels a level brings along (loading `pull` gives `issue` and `pullBase` too). */
export const LEVEL_IMPLIES: Record<string, string[]> = {
  pull: ["issue", "pullBase", "pull"],
  pullBase: ["issue", "pullBase", "pull"],
  issue: ["issue"],
  repo: ["repo"],
};
