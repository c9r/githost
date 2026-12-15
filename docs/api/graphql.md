---
title: GraphQL
description: "POST /api/graphql: the part of GitHub's schema githost answers."
order: 5
---

# GraphQL

GitHub's GraphQL API, the subset `gh` sends (pinned gh 2.107.0: repo view/clone/create, issue create/list/view/comment/close, pr create/list/view/checks/diff/review/merge, `--auto` included, and run view/watch's pull-request lookup). Types and fields use GitHub's names and shapes. Introspection (`__type`, `__schema`) answers from the schema githost serves. It costs no Durable Object call.

- **Request:** `POST /api/graphql` with `{"query", "variables"?, "operationName"?}`. Without `operationName`, the query's only operation runs, as gh sends it. A credential is required, in any form the REST API takes (`Authorization: token …`, `Bearer`, Basic, the session cookie). Without one the answer is 401 `This endpoint requires you to be authenticated.`, and a bad one gets 401 `Bad credentials`. Queries are at most 64 KiB.
- **Answers:** HTTP 200 with `{"data", "errors"}` as GitHub writes them. Each error is `{type?, path, locations, message}`:
  - `NOT_FOUND` for anything the caller can't read. Repositories get GitHub's message, `Could not resolve to a Repository with the name 'owner/name'.`, and an outsider can't tell a private repository from a missing one.
  - `FORBIDDEN` when a role or token doesn't allow the operation.
  - `UNPROCESSABLE` when the REST route refuses the change (not mergeable, a validation failure).
  Partial data comes with the errors, as on GitHub.
- **Access:** before anything runs, every repository the query names is authorized once. A repository is named by `repository(owner, name)`, by a node id in the arguments, or by `repo:`. Every field is then answered by the same `/api/v3` route a REST client would call, with that route's `can()` check. GraphQL adds no permissions of its own: an operation is allowed exactly when its REST route is.

**Limits, checked from the query alone before any call.** An over-limit query gets only `errors` and makes no subrequest:

| Limit | Value | Error `type` |
|---|---|---|
| `first` or `last` on a connection whose `nodes` or `edges` are selected | required, 1–100 | `MISSING_PAGINATION_BOUNDARIES`, `EXCESSIVE_PAGINATION` |
| Nodes: each connection's `first`/`last` times its parents' | ≤ 100,000 | `MAX_NODE_LIMIT_EXCEEDED` |
| Depth (introspection exempt) | ≤ 12 | `MAX_DEPTH_EXCEEDED` |
| Repositories per request, counting every node id in the arguments however long the list | ≤ 3 | `RESOURCE_LIMITS_EXCEEDED` |
| Worst-case subrequests: authorize (1 + 2 per repository) plus each route the query can reach, at that route's audited ceiling | ≤ 10 (the program holds every route to 10 of the 16-subrequest budget) | `RESOURCE_LIMITS_EXCEEDED` |
| A field that needs its own route call (comments, reviews, a pull request's merge state, status checks) under a list of more than one object | refused | `RESOURCE_LIMITS_EXCEEDED` |

So a request's subrequests can't grow with the data. A list is one REST page, whatever the page holds. Per-item detail is asked about one object at a time, as gh does (`pr view`, `issue view`). Every answer carries `x-githost-graphql-plan`, the plan's worst case, beside `x-githost-subrequests`, the measured count. githost's tests hold measured ≤ plan ≤ each operation's ceiling for every operation gh sends. gh's heaviest operations, `pr view` and `pr checks`, plan 10: authorize 3 and the pull request's view 7 (below), which carries its comments, its head commit's checks and its base's required contexts. They measure 8.

A pull request asked for by number or id is read through `GET /api/v3/repos/{owner}/{repo}/pulls/{n}/view`: a githost extension, not a GitHub route (also `/api/repos/:repo/…`), one Repo Durable Object read, with GET pull's calls exactly (at most 10 with authorize; 304 when unchanged, as GET pull). It answers `{pull, reviews, review_comments, comments, comments_last, check_runs, status, required_checks}`:
- `pull`, `reviews`, `review_comments`, `comments`: each `{status, body, link}` as its own GET would answer it (GET pull with `viewer`; the first 100 reviews, review comments and conversation comments);
- `comments_last`: `{offset, body}`, at least the last 100 conversation comments, from `offset`;
- `check_runs` and `status`: the head commit's, as `GET …/commits/{sha}/check-runs?per_page=100` (latest) and `…/status?per_page=100` answer them; null without `checks:read`;
- `rollup`: the head commit's, as `GET …/commits/{sha}/rollup?offset=<checks_offset>` answers it (docs/api/ci.md): counts over every check run and status, and 100 contexts from `?checks_offset=` (default 0); null without `checks:read`. `statusCheckRollup`'s `state` and counts come from it, so a failing check past the first 100 makes it `FAILURE`. Its `contexts` page forward: a request's `contexts(after:)` cursor goes to the view as `checks_offset`, so `gh pr checks` reads every page within its 10. Every `contexts` in one request asks from the same cursor, and `before` isn't served;
- `required_checks`: the base branch's required checks at the head, null without `checks:read`:
  `[{context, app_id, state, satisfied_by, reported_by}]`. `app_id` is the source the rule wants
  (15368: githost's runner; null: any). `state` is one of `success`, `pending`, `failure`,
  `missing`, or `reported`: the rule wants the runner and only a report exists. `satisfied_by` and
  `reported_by` are `{type: "check_run"|"status", id, app_id, login, run_id, url}` or null.
  `satisfied_by` is what made the check pass. `reported_by` is a report that didn't count.

`createPullRequest` from a fork (`headRepositoryId` another repository's, or a `headRefName` of `"owner:branch"`) is `POST …/pulls`' fork path, which authorizes the fork itself: it plans 10 (authorize 3 for the parent, the fork path 7), as `gh pr create -H owner:branch` sends it.

So `comments(first: N)` and `comments(last: N)` (N ≤ 100) and the head commit's `statusCheckRollup` and `isRequired` cost nothing past the view. A comments cursor (`after`, `before`), or another commit's checks, is one more call each.

**Node ids** are `<GitHub's type prefix>_<base64url("<repository id>:<owner>/<name>[:<key>]")>`, e.g. `PR_…` for a pull request, keyed by number. They are stable and opaque, and need no lookup: the name routes to the repository, and the id makes the node id `NOT_FOUND` once the name belongs to another repository. A rename would also end old ids. Accounts' ids are the REST `node_id`. REST answers' `node_id` for issues and pull requests isn't a GraphQL id: take ids from GraphQL.

**githost's additions** (GitHub's clients don't ask for them, and nothing else changes):
- `Bot.agentOwner: Actor`: who the agent acts for (REST's `agent_owner`), wherever a Bot appears (`author`, `mergedBy`, `enabledBy`, `enqueuer`, `viewer`).
- `PullRequestReview.delegatedBy: [Actor!]!`: who delegated the decision the review answered, in order (REST's `delegated_by`).

`PullRequest.mergedBy` is GitHub's, answered from the pull request (no extra call).

**On the split system** (`apps/api`), also: `Repository.labels` (by name) and `milestones`, a page
each in one call, with `totalCount` from one more call only when the page isn't the whole list;
`assignedActors` on issues and pull requests; and `updateIssue`, `updateIssueComment`,
`deleteIssueComment`, `addLabelsToLabelable`, `removeLabelsFromLabelable` (a read and one write,
however many labels) and `replaceActorsForAssignable` (logins, an agent's as `owner/name`, in one
directory read); `reopenPullRequest`, `convertPullRequestToDraft`, `markPullRequestReadyForReview`;
`updatePullRequest` (a `baseRefName` other than the pull's own is refused: changing the base isn't
supported yet); and `requestReviewsByLogin` (`union: false` replaces the requested set; a
`teamSlugs` entry that is an agent's `owner/name` requests that agent, as gh sends one, and teams
aren't served). `Labelable` and `Assignable` are unions here (GitHub's are interfaces): select their
fields with `... on Issue` or `... on PullRequest`.

**Not served here:**
- `search`, Projects (always empty `projectItems`), sub-issues, issue types and dependencies (empty or null);
- reactions' users (counts only);
- `commits` beyond the head commit (use `GET …/pulls/{n}/commits`);
- creating repositories for an organization (use `POST /orgs/{org}/repos`), template repositories;
- `projectIds` on `createIssue` (and, on main's gateway, `assigneeIds`), review comments by diff position (use `threads`);
- `isRequired` for a pull request other than the one the commit was reached from;
- check runs and statuses past a head commit's first 100 each;
GitHub's REST API covers `gh run …`.

**Totals:** collab's list routes now also send `x-total-count` (githost's addition, the list's size), which GraphQL uses for `totalCount`.
