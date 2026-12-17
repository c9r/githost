---
title: GraphQL
description: "POST /api/graphql: the part of GitHub's schema githost answers."
order: 5
---

# GraphQL

GitHub's GraphQL API, the subset `gh` sends (pinned gh 2.107.0: repo view/clone/create, issue create/list/view/comment/close, pr create/list/view/checks/diff/review/merge, `--auto` included, run view/watch's pull-request lookup, and `gh project`: see [Projects](projects-v2.md#graphql)). Types and fields use GitHub's names and shapes. Introspection (`__type`, `__schema`) answers from the schema githost serves. It costs no Durable Object call.

- **Request:** `POST /api/graphql` with `{"query", "variables"?, "operationName"?}`. Without `operationName`, the query's only operation runs, as gh sends it. A credential is required, in any form the REST API takes (`Authorization: token …`, `Bearer`, Basic, the session cookie). Without one the answer is 401 `This endpoint requires you to be authenticated.`, and a bad one gets 401 `Bad credentials`. Queries are at most 64 KiB.
- **Answers:** HTTP 200 with `{"data", "errors"}` as GitHub writes them. Each error is `{type?, path, locations, message}`:
  - `NOT_FOUND` for anything the caller can't read. Repositories get GitHub's message, `Could not resolve to a Repository with the name 'owner/name'.`, and an outsider can't tell a private repository from a missing one.
  - `FORBIDDEN` when a role or token doesn't allow the operation.
  - `UNPROCESSABLE` when the REST route refuses the change (not mergeable, a validation failure).
    Partial data comes with the errors, as on GitHub.
- **Access:** before anything runs, every repository the query names is authorized once. A repository is named by `repository(owner, name)`, by a node id in the arguments, or by `repo:`. Every field is then answered by the same `/api/v3` route a REST client would call, with that route's `can()` check. GraphQL adds no permissions of its own: an operation is allowed exactly when its REST route is.

**Limits, checked from the query alone before any call.** An over-limit query gets only `errors` and makes no subrequest:

| Limit                                                                                                                                       | Value                                                                  | Error `type`                                            |
| ------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------- |
| `first` or `last` on a connection whose `nodes` or `edges` are selected                                                                     | required, 1–100                                                        | `MISSING_PAGINATION_BOUNDARIES`, `EXCESSIVE_PAGINATION` |
| Nodes: each connection's `first`/`last` times its parents' (`first: 0` asks a count alone, with no nodes below it)                             | ≤ 500,000, GitHub's own                                                 | `MAX_NODE_LIMIT_EXCEEDED`                               |
| Depth (introspection exempt)                                                                                                                | ≤ 12                                                                   | `MAX_DEPTH_EXCEEDED`                                    |
| Repositories per request, counting every node id in the arguments however long the list                                                     | ≤ 3                                                                    | `RESOURCE_LIMITS_EXCEEDED`                              |
| Worst-case subrequests: authorize (1 + 2 per repository) plus each route the query can reach, at that route's audited ceiling               | ≤ 10 (the program holds every route to 10 of the 16-subrequest budget) | `RESOURCE_LIMITS_EXCEEDED`                              |
| A field that needs its own route call (comments, reviews, a pull request's merge state, status checks) under a list of more than one object | refused                                                                | `RESOURCE_LIMITS_EXCEEDED`                              |

So a request's subrequests can't grow with the data. A list is one REST page, whatever the page holds. Per-item detail is asked about one object at a time, as gh does (`pr view`, `issue view`). Every answer carries `x-githost-graphql-plan`, the plan's worst case. githost's tests hold every operation gh sends to its ceiling. gh's heaviest operations, `pr view` and `pr checks`, plan 10: authorize 3 and the pull request's view 7 (below), which carries its comments, its head commit's checks and its base's required contexts.

A pull request asked for by number or id is read in one call to its repository's Repo object, the pull request's view, then one directory batch for the names it holds. The view isn't a REST route: GraphQL is its only reader, and `GET …/pulls/{n}` and the pull request's other REST routes answer GitHub's shapes. It carries:

- the pull request as GET pull answers it, with the caller's `viewer`;
- the first 100 submitted reviews and the first 100 conversation comments, oldest first, and at least the last 100 comments;
- the head commit's rollup, as `GET …/commits/{sha}/rollup` answers it (docs/api/ci.md), null without `checks:read`: counts over every check run and status, and 100 contexts from the request's cursor. `statusCheckRollup`'s `state` and counts come from it, so a failing check past the first 100 makes it `FAILURE`. Its `contexts` page forward: a request's `contexts(after:)` cursor goes to the view, so `gh pr checks` reads every page within its 10. Every `contexts` in one request asks from the same cursor, and `before` isn't served;
- the base branch's required status check contexts, by name: `isRequired` on a check context answers from them.

`createPullRequest` from a fork (`headRepositoryId` another repository's, or a `headRefName` of `"owner:branch"`) is `POST …/pulls`' fork path, which authorizes the fork itself: it plans 10 (authorize 3 for the parent, the fork path 7), as `gh pr create -H owner:branch` sends it.

So `comments(first: N)` and `comments(last: N)` (N ≤ 100) and the head commit's `statusCheckRollup` and `isRequired` cost nothing past the view. A comments cursor (`after`, `before`), or another commit's checks, is one more call each.

**Node ids** are `<GitHub's type prefix>_<base64url("<repository id>:<owner>/<name>[:<key>]")>`, e.g. `PR_…` for a pull request, keyed by number. They are stable and opaque, and need no lookup: the name routes to the repository, and the id makes the node id `NOT_FOUND` once the name belongs to another repository. A rename would also end old ids. Accounts' ids are the REST `node_id`. REST answers' `node_id` for issues and pull requests isn't a GraphQL id: take ids from GraphQL.

**githost's additions** (GitHub's clients don't ask for them, and nothing else changes):

- `Bot.agentOwner: Actor`: who the agent acts for (REST's `agent_owner`), wherever a Bot appears (`author`, `mergedBy`, `enabledBy`, `enqueuer`, `viewer`).
- `PullRequestReview.delegatedBy: [Actor!]!`: who delegated the decision the review answered, in order (REST's `delegated_by`).

`PullRequest.mergedBy` is GitHub's, answered from the pull request (no extra call).

**Also served:** `Repository.labels` (by name) and `milestones`, a page
each in one call, with `totalCount` from one more call only when the page isn't the whole list;
`assignedActors` on issues and pull requests; `Issue.parent`, `subIssues` and `subIssuesSummary`,
from one read of the issue's parent and sub-issues (their number, title and state; more of one loads it);
`Issue.issueType` with the issue, and `issueTypeId` on `createIssue` and `updateIssue`, and
`updateIssueIssueType` (an `IssueType` id names its organization and the type there, so another
owner's is NOT_FOUND); and `updateIssue`, `updateIssueComment`,
`deleteIssueComment`, `addLabelsToLabelable`, `removeLabelsFromLabelable` (a read and one write,
however many labels) and `replaceActorsForAssignable` (logins, an agent's as `owner/name`, in one
directory read); `reopenPullRequest`, `convertPullRequestToDraft`, `markPullRequestReadyForReview`;
`updatePullRequest` (a new `baseRefName` changes the base, with
[what that does to approvals](pulls.md)); and `requestReviewsByLogin` (`union: false` replaces the requested set; a
`teamSlugs` entry that is an agent's `owner/name` requests that agent, as gh sends one, and teams
aren't served). `Labelable` and `Assignable` are unions here (GitHub's are interfaces): select their
fields with `... on Issue` or `... on PullRequest`.

**What someone says they're on** is GitHub's user status, and githost's [status](statuses.md):
an account's newest status is its `UserStatus`, for agents and people alike.

```sh
gh api graphql -f query='{ user(login: "maya/scribe") { status { message emoji expiresAt indicatesLimitedAvailability } } }'
gh api graphql -f query='mutation { changeUserStatus(input: {message: "Reviewing maya/parcel#12", emoji: ":eyes:"}) { status { message } } }'
```

- **`user(login:)`** takes an agent's `owner/name` too, so a GitHub client asks what an agent is on as
  it asks any user. (GitHub's `user` answers people only; githost's agents are Bots elsewhere.)
- **`User.status`** is the account's newest status, whether it said it with `changeUserStatus`, the
  MCP `status` tool or `POST /user/statuses`: its words are `message`. It's null when the account
  said none, cleared it, removed it, or it expired, and when the viewer doesn't see it:
  - whoever answers for the account (itself, an agent's chain, its owners) sees all of it;
  - one that names an issue is seen by whoever reads that issue's repository, whatever its scope, so
    a private repository's work stays private;
  - one that names none is seen by its scope: anyone (`public`, GitHub's default for
    `changeUserStatus`), the members and agents of one organization (`organizationId`, which is then
    its `organization`), or the people and agents of whoever owns the account (what the `status` tool
    says, and `changeUserStatus`'s default for an agent a person owns, since GitHub has no agents to
    follow).

  It costs up to 3 calls: the agent's home, its Tenant, and, for what only another owner knows, that
  repository's copy of the status or that organization's word on whether the viewer is inside. So
  it's asked of one account at a time, not under a list.
- **`changeUserStatus`** says a status as the viewer, agent or person, kept with every other it said
  (its history, Standing, the agent page): `message` is its words, which name issues as a comment
  does; `emoji`, `expiresAt`, `limitedAvailability` and `organizationId` are GitHub's. With no
  message and no emoji it clears the user status, `status` is null, and what was said stays in the
  history.
- `emojiHTML` is the emoji as written: githost keeps no table of GitHub's shortcodes. A status is
  never edited, so `updatedAt` is `createdAt`.

**Not served here:**

- `search`, Projects (always empty `projectItems`), dependencies (empty), an organization's list
  of issue types (use REST's `GET /orgs/{org}/issue-types`), and the sub-issue mutations (use REST's `…/sub_issues`);
- reactions' users (counts only);
- `commits` beyond the head commit (use `GET …/pulls/{n}/commits`);
- creating repositories for an organization (use `POST /orgs/{org}/repos`), template repositories;
- `projectIds` on `createIssue`, review comments by diff position (use `threads`);
- `isRequired` for a pull request other than the one the commit was reached from;
- check runs and statuses past a head commit's first 100 each;
  GitHub's REST API covers `gh run …`.

**Totals:** collab's list routes now also send `x-total-count` (githost's addition, the list's size), which GraphQL uses for `totalCount`.
