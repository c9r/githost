/**
 * Each gh GraphQL operation's worst-case subrequests: authorize (3 for one repository) + its
 * sources (api/graphql/sources.ts). tests/api/graphql.ts checks what each measures end to end
 * against it; test/graphql-catalog.test.ts plans every text in tests/gh/catalog.json against it,
 * so a new gh text can't go unaudited.
 */
export const GRAPHQL_CEILINGS: Record<string, number> = {
  UserCurrent: 1, // authenticate only
  RepositoryInfo: 6, // + GET repo (3)
  RepositoryCreate: 5, // authenticate 1 + POST /user/repos 4 (the D1 directory: claim, then settle after the Repo DO)
  IssueRepositoryInfo: 6,
  IssueCreate: 6,
  IssueList: 4,
  IssueByNumber: 5, // + issue 1 + comments 1
  IssueProjectItems: 4,
  CommentCreate: 7, // 5; two aliased addComment in one request: 3 + 2 + 2
  IssueClose: 7,
  PullRequestForBranch: 7, // + list 1 + GET repo 3
  PullRequestCreate: 10, // from a fork: + POST …/pulls' fork path 7 (from a branch here: 6)
  PullRequestList: 4,
  PullRequestByNumber: 10, // pr view: + the pull's view 7 (comments, head checks in it)
  PullRequestProjectItems: 10,
  NodeType: 10, // node(id) { __typename } on a REST node_id: authorize 3 + the object's one read (a pull's view 7 at most)
  PullRequestStatusChecks: 10, // + the pull's view 7 (head checks, required contexts in it)
  PullRequest_fields: 1,
  PullRequest_fields2: 1,
  PullRequestReviewAdd: 8,
  PullRequestMerge: 10, // + the push hooks: a bundle read and a Loader call when a hook matches
  PullRequestAutoMerge: 7,
  PullRequestForRun: 4,
  PullRequestCommentEnds: 10, // + the pull's view 7: first 100 and last 100 comments in it
  PullRequestRollup: 10, // the tests' own: a head's rollup state and counts, and a contexts page past 100 (+ the pull's view 7)
  ViewerAndRepo: 3, // gh api graphql: { viewer { login } repository { nameWithOwner isPrivate } }
};
