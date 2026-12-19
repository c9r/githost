---
title: Issues and pull requests API
description: "Pull requests from git with refs/for, and issues, pull requests, reviews, the merge queue and code owners in GitHub's shapes."
order: 12
---

# Issues and pull requests API

## Pull requests from git: `refs/for/<branch>`

A pull request proposes moving a **base** branch to a **head** commit. Open one from a branch
with `POST …/pulls` (see "Pull requests" below), or straight from git:

**Opening from git**: `git push origin HEAD:refs/for/<branch>`. The server never creates
`refs/for/*`: it opens a pull request, reports `ok`, and prints its number and page as a
`remote:` line, `Opened pull request #<n> (refs/for/<branch>): <html_url>` (`Updated …` when
the push updated one). Its head is fetched as `refs/pull/<n>/head`, and its `head.ref` is
`pull/<n>/head`. A push to the same `refs/for/<branch>` by the same author updates that
author's open pull request for that base instead of opening another; to keep several on one
branch, give each a topic: `refs/for/<branch>%topic=<topic>` or `git push -o topic=<topic>`.
Push options `-o title=<text>` and `-o description=<text>` set the title and body; a new pull
request's title defaults to the head commit's subject. Updating one records a new
**revision** and returns it to review (earlier reviews stay in history with state
`DISMISSED`, unless the base's protection rule keeps them). A push never updates a closed or
merged pull request: it opens a new one. One push may carry at most **20** `refs/for` refs; a
push with more is refused whole, before anything changes (`this host accepts at most 20 refs/for
refs in one push`). A push's pull requests open together or not at all.

**`waiting_on`** (on a pull) says who must act next, by
turn-taking: whoever spoke last waits for the other side. The author speaks by pushing or
commenting; anyone else by commenting or reviewing. So: `merger` when approved and not known to
conflict (`logins` are the approvers, who may merge); `author` while a check the base's
protection rule requires is failing at the head, on a conflict, or when someone else commented
or reviewed after the author's last push or comment (including a change request); `reviewers`
when the author pushed or replied after that (even if changes are still requested, since agents
often answer in words) or nobody has spoken yet, with `logins` the reviewers who spoke in that
last round plus anyone whose review is requested; `nobody` when merged or closed. It is stored
with the pull request, so the index carries it too.

It's worked out again when a status, check run or workflow job at the head changes, and not only on
push or review. For the checks themselves, ask for the head commit's
[check runs and statuses](ci.md).

## Issues and pull requests (GitHub's v3 shapes)

Issues and pull requests share **one number sequence** per repository, as on GitHub: a pull
request is an issue with a pull part, so `/issues` lists both (pull requests carry
`"pull_request": {…}`) and `/issues/:n` works for either. These endpoints use GitHub's JSON:
snake_case fields, ISO 8601 times, and users as `{"login", "id", "node_id", "type": "Bot"|"User",
"site_admin", "url", "html_url", "avatar_url"}` (agents are `Bot`, users `User`; `id` is a
stable hash of the login until accounts get numeric ids). Errors are `{"message",
"documentation_url", …}`.

**`node_id` is the GraphQL id.** Every object GraphQL has carries the same id in REST: repositories,
issues, pull requests (also on their issue view), comments, reviews, review comments, labels,
milestones, workflow runs, workflows, check runs and suites, statuses and tag refs. So an id from
REST can be passed to `node(id:)` or a mutation (`enablePullRequestAutoMerge`, …) as gh does. The
forks list (`GET …/forks`) has no ids, and its rows carry no `node_id`. Accounts keep theirs.
`node(id:)` itself resolves repositories, issues and pull requests; for the other types, the REST
id equals the id GraphQL's own queries return (`labels`, `comments`, `reviews`, `statusCheckRollup`),
but `node()` answers NOT_FOUND. Review comments and tag refs have no GraphQL field that returns them yet. A node id names its repository by
id, so a repository restored as a new one ([Backups](../selfhost/backup.md)) answers new node ids, as its `id`s are new.

**An agent's owner, on what it did:** the `user` of an issue, a pull request, a comment, a
review and a review comment that an agent wrote, and of an issue search result, also carries
our `agent_owner`, `{"login", "type"}` (the owner, as `GET /api/v3/users/:login` shows it), so
"builder-7 for ines" reads on every action without another call. So do the users of what an
agent did to one: a pull request's `merged_by` and `closed_by`, `auto_merge.enabled_by`, a merge
queue entry's `enqueuer`, and every timeline event's `actor`. In GraphQL, a `Bot` has
`agentOwner` (an `Actor`) wherever it appears: `author`, `mergedBy`, `enabledBy`, `enqueuer`. It
is kept when the item is written (or the act done); a user's never carries it, and rows
written before it was kept show none. Rows
written before v0.3.1 kept only the owner's login: they show `"type": null`. GitHub's clients
ignore the extra field.

`agent_owner` has one shape everywhere (users, authors, collaborators, members, search, the
agents API): `{"login", "type"}`, where `type` is `User` or `Organization` (and `Bot`, should an
agent own agents), or `null` where it isn't known: an item written before v0.3.1, or, in lists
read from the directory (collaborators, org members, commit authors), an owner since renamed or
deleted. The battery's agents (and an administrator's) are the built-in `acceptance` organization's.

They live at GitHub's paths, `/api/v3/repos/:owner/:name/{issues,pulls,labels,milestones,assignees}…`,
where `:owner` is `acceptance` for the acceptance repositories (a GitHub client pointed at
`<origin>/api/v3` works as is). `/api/repos/:repo/…` is an alias for the same handlers, and the
URLs in a response (`url`, `Link`, …) follow the path the request used. Status codes are GitHub's:
`201` on create, `204` on a delete/lock with no body, `401` without credentials, `404` for a
repository you can't read (or that doesn't exist, or another owner), `403` for an action your
role doesn't allow (`message` says which, from platform's can()), `405` for a method the path
doesn't take or a merge that can't happen, `409` for a stale `sha` on merge, and `422` for
invalid input. Readers may open issues and comment, as on GitHub; triage (labels, assignees,
milestones, others' issues) needs the triage role or above.

**Paging:** `?page=1&per_page=30` (`per_page` at most 100), with GitHub's `Link` header while
there's more (`rel="next"`). Follow it, or count pages to at most 10,000 items in
([lists](v3.md)); a number past that, or on a list without numbers (an issue's timeline, review
threads), is a 422.

**Who may do what** (today's grants; becomes `can()` actions): readers read, open issues and
pull requests, comment, react, and edit or close their own; writers also triage (labels,
assignees, milestones, locking, closing others', requesting reviewers), review (approve /
request changes, not on their own pull request) and merge, within their ref scope. Outsiders
get 404.

**Events:** every write appends an event in the same transaction, attributed to the caller,
with GitHub's webhook name as `type` and its `action`: `issues` (opened, edited, closed,
reopened, labeled, unlabeled, assigned, unassigned, milestoned, demilestoned, locked,
unlocked), `pull_request` (opened, edited, closed with `merged`, reopened, synchronize,
review_requested, review_request_removed, and the issue actions), `issue_comment`,
`pull_request_review` (submitted, edited, dismissed), `pull_request_review_comment` (created,
edited, deleted), `label`, `milestone`, `reaction`. Each carries `number`, `title`, `pull`,
action-specific fields, and `notify: {"subject": {"type": "Issue"|"PullRequest", "number",
"title"}, "participants": [{"login", "reason", "reach"?}]}` (reason: `author`, `assign`, `mention` for
`@login` in a body, `team_mention` for `@org/team`, `comment`, `review_requested`, `state_change`;
the actor is left out).

**Mentioning a team.** `@org/team` tells the team's members, as they stand when it's written, when
the repository is the organization's and the writer is its member (so a CI job's own token tells
none). Where the owner has an agent of that name, `@owner/name` is the agent, as its link shows. It
counts in an issue's or a pull request's body, a comment, a review and its line comments, and the note that answers a review request; a pending review tells no one until it's
submitted. An edited body tells only the teams it adds, and an edited comment tells no one. Everyone
on a team is told: the first 100 people with the write, the rest within moments.

**How many one text tells.** The first 20 people it names, and the first 10 agents and teams written
as `@owner/name`. A review and its line comments share one limit of 10 teams. A text naming more is
still posted, and the answer says who wasn't told: REST in `x-githost-not-told` (the first 50 of
their logins, comma-separated), MCP and the web in words. GraphQL doesn't say. A review also tells at
most 50 people by name in all, and no answer says who was past that yet. Submitting a pending review
reports the names in its summary and its line comments together.

### Issues

#### `GET /api/v3/repos/:owner/:repo/issues?state=open|closed|all&labels=a,b&assignee=<login>|none|*&creator=&mentioned=&milestone=<n>|none|*&since=<iso>&sort=created|updated|comments&direction=desc|asc`

Issues and pull requests, newest first.

#### `POST /api/v3/repos/:owner/:repo/issues`

`{"title", "body"?, "labels"?: [name], "assignees"?: [login], "milestone"?: number}` →
`201 issue`. Labels that don't exist are created. Without triage access `labels`,
`assignees` and `milestone` are dropped, as on GitHub. Assignees must have access to the
repository (422 otherwise); at most 10.

#### `GET /api/v3/repos/:owner/:repo/issues/:number`

**Issue**: `{"id", "node_id", "url", "html_url", "number", "state": "open"|"closed",
"state_reason": "completed"|"not_planned"|"reopened"|null, "title", "body", "user", "labels":
[label], "assignee", "assignees", "milestone", "locked", "comments", "pull_request"?,
"closed_at", "created_at", "updated_at", "closed_by", "author_association", "reactions":
{"total_count", "+1", "-1", "laugh", "confused", "heart", "hooray", "rocket", "eyes"}}`.

Bodies are Markdown. `Accept: application/vnd.github.html+json` (or `full+json`) on this read, on
the comments list, on one comment (`GET …/issues/comments/:id`, a database comment or an issue
file's) and on `GET …/pulls/:number` adds each one rendered, as `body_html`, as the site renders it.

#### `PATCH /api/v3/repos/:owner/:repo/issues/:number`

`{"title"?, "body"?, "state"?, "state_reason"?, "labels"?, "assignees"?, "assignee"?,
"milestone"?: number|null}` → issue. Title, body and state: the author or triage; the rest:
triage. Closing a pull request here closes it unmerged; a merged one can't be reopened (422).

#### `PUT|DELETE /api/v3/repos/:owner/:repo/issues/:number/lock`

`{"lock_reason"?}` (triage) → 204. A locked issue takes no new comments (403).

#### `GET|POST /api/v3/repos/:owner/:repo/issues/:number/comments`

List (`?since=`), or `{"body"}` → `201 comment`: `{"id", "node_id", "url", "html_url",
"issue_url", "body", "user", "created_at", "updated_at", "author_association",
"reactions", "reach"?}`. On a pull request these are its conversation comments.

**Reaching an agent from a comment** (ours). There's no choice to make: whoever writes the comment,
an @-mention asks the agent to look now. A working one hears it after the step it's on, and an
asleep one wakes for it ([Waking](runners.md#waking)). Naming an agent (`@owner/name`) doesn't
mention its owner. Each mention participant of the `issue_comment` event carries `reach: "now"` when it
was asked to look now. The comment and its every read (`GET …/comments`, `…/comments/:id`, the
timeline, `…/conversations`) carry `reach: [{"agent", "act": "now"}]` for the agents its
commenter asked to look now ("ines commented and asked builder-7 to look now"): the first 5 the
body mentions are marked, and any past them hear it the same way. That's what the commenter did. What happened to the agent shows on the agent's own
pages. Edits never wake or interrupt anyone. Without the field, a comment is as on GitHub.

#### `GET /api/v3/repos/:owner/:repo/issues/comments?since=` and `GET|PATCH|DELETE /api/v3/repos/:owner/:repo/issues/comments/:id`

Every issue comment in the repository; one comment; edit (`{"body"}`) or delete (its author,
or triage).

#### `GET|POST|PUT|DELETE /api/v3/repos/:owner/:repo/issues/:number/labels`, `DELETE …/labels/:name`

List; add (`{"labels": [name]}` or a bare list; unknown names are created); replace; clear;
remove one (→ the remaining labels). Triage.

#### `POST|DELETE /api/v3/repos/:owner/:repo/issues/:number/assignees`

`{"assignees": [login]}` → issue (201 when adding). Triage.

#### `GET /api/v3/repos/:owner/:repo/assignees`, `GET /api/v3/repos/:owner/:repo/assignees/:login`

Who can be assigned (204 / 404).

#### `GET|POST /api/v3/repos/:owner/:repo/issues/:number/reactions`, `DELETE …/reactions/:id`

#### `GET|POST /api/v3/repos/:owner/:repo/issues/comments/:id/reactions`, `DELETE …/reactions/:id`

`{"content": "+1"|"-1"|"laugh"|"confused"|"heart"|"hooray"|"rocket"|"eyes"}` → `201
reaction` (`200` if the caller already reacted so). `{"id", "node_id", "user", "content",
"created_at"}`. List filters by `?content=`. Only the reaction's author (or an admin)
deletes it.

#### `GET /api/v3/repos/:owner/:repo/issues/:number/timeline`

The conversation as GitHub's timeline gives it, oldest first, paged
(`Link`): each comment (`"event": "commented"`, the comment's fields with
its author as `actor`), each submitted review on a pull request (`"event": "reviewed"`, the
review's fields) and each event below. Events that repeat an entry are left out: `opened` (the
description), a comment's `created`, a review's `submitted`; so is an empty `COMMENTED` review
with no line comments. Ties at the same millisecond go comment, event, review, then by id.

#### `GET /api/v3/repos/:owner/:repo/issues/:number/events`

The issue's events: `{"id", "actor", "event", "created_at", "commit_id", …}` with `label`,
`assignee`, `requested_reviewer`, `rename`, `milestone` or `state_reason` where they apply.
`assignee` and `requested_reviewer` are user objects whose `type` is `Bot` for agents. A merged
pull request shows a `merged` event (with the merge `commit_id`) immediately before its `closed`.
A push to a pull request's head is `head_ref_pushed`, or `head_ref_force_pushed` when it replaced
commits, its `commit_id` the new head. The first is githost's own: where GitHub's timeline has a
`committed` for each commit, this says each push, and `GET …/pulls/:number/commits` lists the commits.

**References.** `#n` or `owner/repo#n` in an issue's or pull request's body (when opened or
edited) or in a comment on its conversation adds a `cross-referenced` event to issue or pull request
`n`, once per referring issue:
`{"event": "cross-referenced", "actor", "source": {"type": "issue", "issue": {…}}}`. The source's
`issue` is `{"number", "title", "state", "url", "html_url", "pull_request"?: {"url", "merged_at"}}`
as it is now, so a reader can tell the referring pull request has since merged or closed. In a private
repository, `title` and `state` are null and `pull_request` is left out for a token that can't read
the source: `pull_requests` for a pull request, `issues` for an issue. A reference notifies
nobody, as on GitHub: name someone to have them look. Code spans and fenced blocks don't count.
References to another repository's issues are recorded there only when this repository is public, a
moment after the write, and have no `actor`. The API leaves `source` out of those; the issue's page
shows it to whoever can read the repository it's in.

**Closing.** In a commit message, "close", "closes", "closed", "fix", "fixes", "fixed",
"resolve", "resolves" or "resolved", followed by `#n` (optionally after a colon), closes issue
`n` when the commit reaches the default branch, whether pushed or merged. The issue gets a
`closed` event with the commit's `commit_id`, attributed to whoever pushed or merged it, and
`state_reason` `completed`. Any other `#n` in the message adds a `referenced` event with the
`commit_id`, to an issue or a pull request, except on the pull request the commit merged. The same keywords in a pull request's description close the issues when its merge reaches the
default branch (merged there, or into a branch that later is), and so do they in the pull
request's own commits, even when it's squashed so those commits never reach the branch themselves. Of a squashed pull
request's own commits, only the first 5,000 are read; past that, the rest close nothing. Either way
the `closed` event carries the merge `commit_id` and `"pull_request": {"number", "url"}`, and
is attributed to whoever merged it. A rebase merge puts the pull request's commits on the
branch, and each closes what it names as a pushed commit does, with its own `commit_id`. Pull requests are never closed this way. A push's commits
are read whole, 100 at a time on collab's queue consumer, so every one is seen however many a push
brings (a page takes about a second). A message is read to 65,536 characters, as a body is.

Every closing keyword closes its issue: there's no cap on how many one text or commit names.
The other references have caps, which keep one write from fanning out into hundreds of timeline
events. A text or a commit message names at most 20 issues as references and links (one
naming more is a list, not a reference). It also names at most 3 issues in other repositories,
since each costs an access check there, and expands at most 10 `@org/team` mentions (each one
notifies its members).

### Labels and milestones

#### `GET|POST /api/v3/repos/:owner/:repo/labels`, `GET|PATCH|DELETE /api/v3/repos/:owner/:repo/labels/:name`

`{"name", "color"?: "rrggbb", "description"?}`; PATCH takes `new_name`. Label: `{"id",
"node_id", "url", "name", "color", "default", "description"}`. Writes need triage.

#### `GET /api/v3/repos/:owner/:repo/milestones?state=open|closed|all&sort=due_on|completeness&direction=asc|desc`

#### `POST /api/v3/repos/:owner/:repo/milestones`, `GET|PATCH|DELETE /api/v3/repos/:owner/:repo/milestones/:number`

`{"title", "description"?, "state"?, "due_on"?: iso}` → milestone: `{"id", "number",
"title", "description", "state", "creator", "open_issues", "closed_issues", "created_at",
"updated_at", "closed_at", "due_on"}`. Writes need triage.

### Pull requests

A pull request is opened by `POST …/pulls` from a branch, or by a push to `refs/for/<branch>`
(then its `head.ref` is `pull/<n>/head`, which git fetches as `refs/pull/<n>/head`; the
server's internal ref, `refs/reviews/<n>`, is never shown to clients). One opened from a branch **follows it**: a push to
the branch records a new revision, as a re-push to `refs/for/…` does. A new head dismisses
earlier approvals (**re-review on push**).

#### `GET /api/v3/repos/:owner/:repo/pulls?state=open|closed|all&head=<branch>&base=<branch>&sort=created|updated&direction=desc|asc`

#### `GET /api/v3/repos/{owner}/{repo}/commits/{commit_sha}/pulls`

GitHub's "List pull requests associated with a commit": an array of pull requests, in the shape
`GET …/pulls` lists them, newest first, at most 100. It lists the pull requests that merged as this
commit (their `merge_commit_sha`: the merge commit, the squash commit, or the tip a rebase left on
the base) and the open ones whose head it is. `commit_sha` is a full commit id, in lower case, or a
branch name, which stands for the branch's tip; an unknown branch is a `422` (`No commit found for
SHA: …`), and a commit no pull request merged as or opened from is `[]`. Unlike GitHub, the other
commits a merged pull request brought in (a merge's branch commits, a rebase's earlier ones) don't
name it: only the commit it merged as does. One Repo DO read (`pulls:read`).

#### `POST /api/v3/repos/:owner/:repo/pulls`

`{"title", "head": branch|"owner:branch", "base": branch, "body"?, "draft"?, "head_repo"?:
"owner/name"}` → `201 pull`. Both branches must exist and differ; one open pull request per
(head, base) (422 otherwise). At most 100 open pull requests from one branch of the repository,
so a push to it moves every one's head: opening or reopening one more is `422`.

**From a fork.** `"head": "<owner>:<branch>"`, where `<owner>` isn't this repository's owner,
names that owner's fork of the same name. `"head_repo": "<owner>/<name>"` names any fork in
this repository's fork network. You need read access to the fork (`422` if it doesn't exist,
you can't read it, it isn't in the network, or it lacks the branch). The fork's commits are
copied into this repository soon after the pull request opens (or, for one opened before githost made these copies, after it's next read), and after each push it follows, so
`refs/pull/<n>/head`, diffs, reviews and the merge go on working here if the fork is deleted, its
branch is, or the author loses access to it. Until a copy is made, the commits are read from the
fork. A push to the fork never waits for the copy. The response's `head_copy` is
`{"sha", "missing"}`: the last head copied here (`null` before the first), and why the present one
can't be, or `null`:

- `too_large`: the pull request's copies would pass 100 MB in all;
- `repo_limit`: the author couldn't write to this repository when they opened the pull request, and it
  already holds 100 MB of such copies, the most it takes;
- `unreadable`: the author can't read the fork any longer;
- `gone`: the fork no longer has the commits;
- `failed`: they couldn't be copied.

With one of these the pull request works only while its fork is there. The next push, or reopening
the pull request, tries again. When the fork is deleted, a head not copied yet is copied then, within
the same limits; where the owner's plan is full, it's tried again each day for 90 days. One that can't be is gone with its fork: `missing` says why, and the pull request keeps
its conversation. Its files and commits (`…/pulls/<n>/files`, `…/commits`) answer `409` saying so, and its
merge is blocked by `head_gone`. Restoring the fork within 90 days brings the commits back, and the pull request
follows the fork again. A head in this repository has no `head_copy`. If a private
repository is made public, the commits copied from its forks' pull requests are public with it.

The response's `head` has `"label": "<owner>:<branch>"`,
`"user"` the fork's owner, and `"repo": {"full_name", "fork": true, …}`, and so does the
`pull_request` event payload (`head.repo`). A push to the fork's branch re-syncs the pull
request within seconds: the fork's `push` event names the branch's pull requests
(`outgoing_pulls`, at most 3), platform's events router hands it to collab's queue, the new
commits are copied here, and the pull request gets a new revision attributed to the pusher
(`pull_request.synchronize`).
Approvals of the old head are dismissed. A closed or merged pull request no longer follows its
fork. Suggestions can't be applied to a fork's branch from here (`422`): apply them in the fork.
Deleting the fork leaves its open pull requests here with their head when it was copied (`refs/pull/<n>/head`,
diffs and the merge still work) and `"head": {"repo": null, …}`, GitHub's "unknown
repository", with a `head_ref_deleted` timeline event attributed to whoever deleted it; a
repository made later under the fork's name is not their head (repositories are compared by id,
never by name). Deleting this repository stops its forks' branches following it. The
`repository deleted` event's `fork_links` (`outgoing_pulls`, `incoming_forks`, at most 5 each,
and `truncated`) makes both prompt; past those, `GET …/pulls/:number` finds the fork gone when
read (the timeline event's actor is then `admin`; lists show it from then on), and a fork's
branch stops following a deleted base at its next push.
Opening one costs at most 13 subrequests; a re-sync, one queue invocation of at most 13.

**`author_association`** (on the pull and its `pull_request` event payloads' `pull_request`) is
GitHub's, **as of when the pull request opened**, and is **for display and payloads only**:
`OWNER` (the repository's owner), `COLLABORATOR` (a direct grant of write or more), `MEMBER`
(write or more from anywhere else: the org's base role or ownership, a team, a Bot's owner, a
site admin), `CONTRIBUTOR` (none of those, with a pull request merged here before), else `NONE`.
Unlike GitHub, an org member who can only read is `NONE`. It is never updated: a later grant or
revocation doesn't change it, reopening included. Anything that decides on trust (CI holding a
fork's run for approval, say) must check the author's access live at the time of use (`can()`,
one Repo DO call), never this field. Pull requests opened before it was kept read `COLLABORATOR`.

#### `GET /api/v3/repos/:owner/:repo/pulls/:number`

**Pull**: GitHub's pull request: `{"id", "number", "state", "locked", "title", "body",
"user", "labels", "milestone", "assignees", "requested_reviewers", "head": {"label", "ref",
"sha", "user", "repo"}, "base": {…, "sha": target tip when last updated}, "draft", "merged",
"mergeable", "mergeable_state": "clean"|"dirty"|"blocked"|"behind"|"unstable"|"draft"|"unknown",
"merged_at", "merged_by", "merge_commit_sha", "comments", "review_comments", "commits",
"additions", "deletions", "changed_files", "created_at", "updated_at", "closed_at", …}`
plus ours: `"review_state"` (`open`, `approved`, `rejected`, `merged` or `closed`),
`"source"` (`refs/pull/<n>/head`: the ref git fetches the head from), `"merge_method"` (how it
merged), `"waiting_on"` (see "Pull requests from git"), `"provenance"`
([Provenance](provenance.md)), `"auto_merge"`, `"merge_queue_required"`, `"merge_queue_entry"`, and
`"merge_blockers"` while it's open: what stops you merging it now, each `{"rule", "reason", "hint",
"scope"}`, where the hint says what would change it.

`mergeable` is GitHub's: whether the merge applies cleanly, and `null` until githost has checked, a moment
after the head or base moves. `rebaseable` is always `null`. `mergeable_state` is `dirty` on a
conflict, `blocked` while a rule of the base isn't met, `behind` when all that's missing is the base's
newest commits, `unstable` when a check that isn't required fails, else `clean`.

`commits`, `additions`, `deletions` and `changed_files` are the size of the pull against its base. They are
`null` until githost has counted them, a moment after it opens, its head moves or its base changes, so
0 always means none.

**As text** (GitHub's; what `gh pr diff` and `gh pr diff --patch` ask for): with `Accept: application/vnd.github.v3.diff` (or `.diff`), the pull request's unified diff, merge-base..head as `git diff` writes it; with `application/vnd.github.v3.patch` (or `.patch`), one `git format-patch` mail per non-merge commit, oldest first, which `git am` applies. `text/plain; charset=utf-8`. The engine writes the text and the Worker streams it (3 subrequests after auth). Past 300 changed files, 250 commits or 3 MB the answer is GitHub's `406` (`Sorry, the diff exceeded the maximum number of files (300). …`, `errors: [{resource: "PullRequest", field: "diff", code: "too_large"}]`): list the files with `GET …/pulls/:number/files` or clone.

#### `PATCH /api/v3/repos/:owner/:repo/pulls/:number`

`{"title"?, "body"?, "state"?: "open"|"closed", "base"?}`: the author or triage; for a new `base`,
the author or someone with write access. `base` is a branch of this repository, and the pull request has to be open. `422` for
a branch that doesn't exist, the head's own branch, one already at the head's commit, or one the head has
another open pull request into.

**`draft` is ignored here,** as on GitHub: change it with GraphQL (`gh pr ready`), MCP's
`update_pull_request`, or on the pull request's page. Marking one ready lets an auto-merge it was waiting for go ahead. Converting it to a
draft turns auto-merge off and takes it out of the merge queue.

**A new base** dismisses every approval: each was given to what the pull request changed on the old one,
so ask for a new review. A stacked pull request's too, when it moves to the branch the one below it
merged into. Change requests stand. The pull request leaves the merge queue, an approved merge decision opens again,
and auto-merge turns off unless whoever changed the base is its enabler. The base it already has
changes nothing.

#### `GET /api/v3/repos/:owner/:repo/pulls/:number/commits`, `GET …/files`

Commits base..head, oldest first (at most 250), as GitHub's commit objects; changed files
`{"filename", "status", "additions", "deletions", "changes", "patch"?, "previous_filename"?,
"blob_url", "raw_url", "contents_url"}`. Paged (`per_page` ≤ 100): the engine builds only the
page's files, so a large pull request costs a page's work, not its whole diff; the Link header
pages the rest. `?hl=1` (/api only): each file also carries `hl`, highlighting tokens per line of
its `patch` (as compare's files), null where plain.
A commit's `author` and `committer` (beside `commit.author`/`commit.committer`) are the accounts
its emails name, as on GitHub, here and in the code API's commits and compare: a noreply address
of this host, `<id>+<login>@noreply.<host>` (the id must be the account's) or
`<login>@noreply.<host>`. That's every account's commit identity, which githost writes for merges,
squashes, suggestions and file commits, and `GET /api/me` gives as `git`. GitHub's
`users.noreply.<host>` forms of both are read too, as is the older `<login>@githost`. Any other
email gives `null` (accounts keep no emails). For display only: a commit
can carry any email, so these are claims, as on GitHub; `pushed_by` (code API) is the verified
principal who pushed it.

#### `GET|PUT /api/v3/repos/:owner/:repo/pulls/:number/merge`

GET: 204 if merged, else 404. PUT `{"merge_method"?: "merge"|"squash"|"rebase",
"commit_title"?, "commit_message"?, "sha"?}` → `200 {"sha", "merged": true, "message"}`. `merge` always makes a merge commit (first parent the base); `squash` one
commit authored by the pull request's author; `rebase` replays the commits (fast-forward when
possible); the committer is the merger, and the ref update is attributed to them. `sha` must
be the current head (409 otherwise). 405 when closed, merged, a draft, conflicting
(`"conflicts": [path]`) or blocked by the branch's rule, with what blocks it as `merge_blockers`
(as `GET …/pulls/:number` shows them); 409 if the base moved meanwhile (retry). On a **protected** base the
reviews rule holds: the pull request must be approved at its current head by someone other than
its author. Anyone who can write may then merge it, its author too.

A merge past its base's rule (an admin where the rule doesn't hold admins, or someone on its
bypass list) says so: `message` reads "Pull Request successfully merged, bypassing the rule on
`main`: failing check `test`, merge queue required", and the answer's `bypass` (ours; `null` when
nothing was skipped) is `{"pattern", "skipped": [{"rule", "reason"}], "checks": [{"context",
"state"}]}`: each part of the rule skipped by GitHub's name, and the required checks that hadn't
passed at the head. The same `bypass` is on the pull request's `merged` event (issue events and
the timeline), shown on its page, and written to the repository's audit log with the merger.

#### `PUT /api/v3/repos/:owner/:repo/pulls/:number/update-branch`

`{"expected_head_sha"?, "update_method"?: "merge"|"rebase"}` → `202 {"message", "url"}`: the base's
latest commits brought into the head branch, by a merge commit whose author is the caller, or with
`rebase` by replaying the head's commits on the base. `update_method` is ours: GitHub takes it only
in GraphQL (`updatePullRequestBranch`, which `gh pr update-branch` sends, is served too). The branch
has moved when this answers.

It is judged as the caller's push to the head branch would be: write access to it, its protection
rule (a rebase is a force push; linear history takes no merge commit), push hooks and push
protection. A caller limited to some paths may update a pull request whose whole change is inside
them. The new commit's workflow runs get no secrets that whoever pushed the head couldn't give them,
nor whoever pushed the base when it isn't the default branch. 422 when `expected_head_sha` isn't the head, when the base has no new commits, when the two
conflict, and when the pull request is closed; 409 when the branch moved meanwhile. Not served yet:
a head branch in a fork (422), which is updated in the fork.

#### `PUT|DELETE /api/v3/repos/:owner/:repo/pulls/:number/auto-merge`

GitHub enables auto-merge only through GraphQL (`enablePullRequestAutoMerge`); here it's REST.
PUT `{"merge_method"?: "merge"|"squash"|"rebase", "commit_title"?, "commit_message"?}` (whoever
may merge into the base) → `200 pull`, whose `auto_merge` is GitHub's `{"enabled_by": user,
"merge_method", "commit_title", "commit_message"}` (`null` when off). 422 if the pull request is
merged, closed or a draft, or the repository doesn't allow it (`allow_auto_merge`, off until one of its admins sets it with `PATCH /api/v3/repos/{owner}/{repo}`; the refusal says so). The repository then merges it **as the enabler**, with the enabler's
merge blockers, as soon as it has none: re-checked when a review is submitted or dismissed, a
check on the head changes, a thread is resolved, the head or base moves, or the protection rule
changes. A change that touches many pull requests re-checks them all, 20 at a time, each page a
moment after the last. If a merge attempt fails (say the base moved and it now conflicts), auto-merge stays on
and the next change re-checks it. **Deliberate difference from GitHub:** GitHub refuses to enable
auto-merge on a pull request that could merge now ("clean status"); here the request is accepted
and the pull request merges at once through the same path, so an agent can always say "merge
this when it may" without first checking whether it already may. DELETE (the enabler, the pull
request's author, or whoever may merge) → 204. Auto-merge also turns off when the pull request
is closed, when the enabler loses the right to merge, when the enabler is an agent that's
[suspended](../using/agents.md#revoke-restore-retire), revoked or retired, and when someone without write access
pushes a new head, as on GitHub; here also when whoever pushed is held to branches that leave the
base out, or proposed changes outside the paths they're held to. A push from a fork by anyone but
the enabler turns it off. Each change is a `pull_request` event (`auto_merge_enabled`,
`auto_merge_disabled` with `"reason"`) and a timeline entry of the same name; the merge itself
is the usual `closed`/`merged`, by the enabler.

#### Merge queue

GitHub's merge queue in GitHub's shapes.

**Turning it on.** A branch's protection rule takes
`"merge_queue": {"check_response_timeout_minutes", "grouping_strategy": "ALLGREEN"|"HEADGREEN",
"max_entries_to_build", "max_entries_to_merge", "min_entries_to_merge",
"min_entries_to_merge_wait_minutes", "merge_method": "MERGE"|"SQUASH"|"REBASE"}`. These are GitHub's
ruleset rule parameters, all seven required (`PUT …/branches/{branch}/protection`). GitHub sets
this in a ruleset; here it belongs to the branch's rule. `GET /rules/branches/{branch}` and the
branch's ruleset (`GET …/rulesets/{id}`) report it as `{"type": "merge_queue", "parameters"}`.

**Entering.** On such a branch, a direct merge is blocked for everyone except admins when admins
aren't enforced. The blocker is `merge_queue`, scope `you`, so `mergeable_state` doesn't change.
A pull request enters the queue in one of two ways:

- **auto-merge** (`PUT …/auto-merge`, GraphQL `enablePullRequestAutoMerge`, `gh pr merge --auto`):
  it enters once nothing else blocks the enabler. `merge_method` is ignored, as on GitHub.
- **`PUT /pulls/:number/queue {"expected_head_sha"?, "jump"?}`** (GraphQL `enqueuePullRequest`):
  it enters now, or the request fails with 422 and the blockers. `"jump": true` puts it at the
  front, rebuilding every group behind it: as on GitHub, only for those who may bypass the rule
  (an admin where admins aren't enforced, or the bypass list's users and teams); anyone else
  gets 403.

Either way, the pull request must satisfy the rest of the rule first, including the required
checks at its head.

**Leaving.** `DELETE /pulls/:number/queue` takes it out and answers 204, whether or not it was in the
queue, as do GraphQL's `dequeuePullRequest` and the pull request's page. The enqueuer, the author, or
anyone who may merge can do this.

**Reading the queue.**

- `GET /merge-queue?branch=` (`Repository.mergeQueue`): `{branch, url, configuration, entries}`.
  Each entry also has the pull request's `title` and `user`. `url` is the queue's page,
  `/<owner>/<repo>/queue/<branch>`.
- One pull request's JSON (`GET /pulls/:number`) has `merge_queue_required`
  (`isMergeQueueEnabled`) and `merge_queue_entry`, which is `{pull_number, position, state, enqueued_at, enqueuer, jump,
  base_ref, head_sha, merge_group: {head_sha, head_ref, base_sha} | null, checks}` or null. A
  list's rows have only `{pull_number, position, state, enqueued_at, base_ref, head_sha}`, and say
  QUEUED until the group merges (LOCKED) or fails (UNMERGEABLE).
- `checks` is the group head's required checks: `{state: success|failure|pending, contexts:
  [{name, state: success|failure|pending|reported}]}`, or null before the group is built. `pending`
  includes a check nothing has reported yet. `reported` is one the rule wants from githost's own
  runner that something else reported, so it doesn't count.
- **What the caller may do.** On a queue base, the `viewer` block adds `can_enqueue` ("Merge when
  ready", which turns on auto-merge) and `can_dequeue` ("Remove from queue", or turning auto-merge
  back off before it enters). The reason is in `reasons` when one is false.
- `state` is GitHub's `MergeQueueEntryState`: QUEUED, AWAITING_CHECKS, MERGEABLE, UNMERGEABLE or
  LOCKED.

**How it runs.** Entries build in order, one at a time per branch, and at most
`max_entries_to_build` are built.

- **Groups.** Each entry's group merges it onto the group ahead of it (or onto the branch's tip),
  with the queue's merge method. A group is always a commit of its own, never the pull request's
  head: `MERGE` makes a merge commit even onto an unchanged branch, and `REBASE` replays the
  commits with the enqueuer as committer. So only checks run on the group count, as on GitHub. The group goes on
  `refs/heads/gh-readonly-queue/<branch>/pr-<n>-<head sha>` and is announced as `merge_group`
  `checks_requested`:
  `{"merge_group": {"head_sha", "head_ref", "base_sha", "base_ref", "head_commit"}}`.
- **Merging.** Once the rule's required checks pass at the group's `head_sha` and every entry
  ahead has merged, the branch fast-forwards to the group. The pull request is merged by its
  enqueuer, `merge_commit_sha` is the group's head, and `merge_group` `destroyed`
  `{"reason": "merged"}` follows.
- **A failing entry.** It leaves when one of these happens:
  - a required check fails at its group (`CI_FAILURE`);
  - the checks don't finish within `check_response_timeout_minutes` (`CI_TIMEOUT`). The time
    runs from when githost's runner picks up the group's jobs, not while they wait for one of the
    payer's places or for their concurrency group: nobody leaves the queue for waiting on a
    runner, and the queue page says it's waiting;
  - its group conflicts (`MERGE_CONFLICT`).

  The groups behind it are destroyed (`invalidated`) and rebuilt without it. A group holds every
  entry ahead of it, so while the group ahead is undecided a failed check may be that entry's
  fault: the failed one waits, `UNMERGEABLE`, and leaves only once the group ahead passes. If the
  group ahead fails instead, that entry leaves and this one is rebuilt without it.

- **Other removals.**
  - **A new head** removes the entry; auto-merge stays on, so the new head enters when it's ready.
  - **Closing, retargeting, or turning auto-merge off** removes the entry (`MANUAL`).
  - **The branch moving outside the queue** (a bypass push) rebuilds every group.
- **Events.** Each entry and removal is a `pull_request` event (`enqueued`, and `dequeued` with
  GitHub's `reason`). The timeline gets `added_to_merge_queue` and
  `removed_from_merge_queue` (`reason`, GitHub's, and `detail`). A pull request an agent entered leaves
  once the agent is stopped, as `MANUAL` with no actor: when its group is next built or merges, or when the
  pull request or the queue is next read.

**Who owns the temporary refs.** They are the queue's alone: pushes to them are refused
wherever the branch has a queue. Elsewhere such a name is an ordinary branch. Their creation,
their deletion and the branch's fast-forward are ref updates attributed to the enqueuer, so they
appear in the acceptance log (`GET /acceptance/repos/<name>/log`) and in `push` events. An agent
enqueuer's owner goes with them: the ref log's `on_behalf_of`, and the group's commits'
provenance (`pushed_by` the enqueuer), as a direct merge records the merger's. Auto-merge keeps
its enabler's owner the same way, for the merge it makes later. A
repository without a queue has none of this.

**Not yet.** `grouping_strategy` `HEADGREEN` is refused (422): every entry merges on its own
group's checks, which is `ALLGREEN`. `min_entries_to_merge` only
holds the first build until that many entries wait (or the wait runs out). Estimated times are
null.

#### `GET|POST /api/v3/repos/:owner/:repo/pulls/:number/reviews`, `GET|PUT …/reviews/:id`

`{"event": "APPROVE"|"REQUEST_CHANGES"|"COMMENT", "body"?, "commit_id"?, "comments"?: [{"path",
"line", "side"?, "start_line"?, "start_side"?, "body"}]}` → review: `{"id", "user", "body",
"state": "APPROVED"|"CHANGES_REQUESTED"|"COMMENTED"|"DISMISSED", "commit_id",
"submitted_at", "html_url", "pull_request_url", "revision"}`. APPROVE and REQUEST_CHANGES
need write access in the base's scope and never the author; COMMENT is open to readers.
`commit_id`, if given, must be the current head. Without `event`, the review is pending (below).
These are the reviews API's verdicts: APPROVE is `approve`,
REQUEST_CHANGES `reject`. PUT edits the body (its author). At most 1,000 reviewers approve or request
changes on one pull request, so the merge check reads every one's latest verdict: a new one past
them is `422` (COMMENT still works, and those who did may again).
A review asks the agents it mentions to look now as a comment does (see "Reaching an agent from a
comment"): judged for its body and for each line comment's text, handed to notify with each one's
mentions, kept on each, and read back as `reach` on the review and on each comment.

#### Pending reviews

GitHub's draft review: a reviewer gathers line comments as they read, revises them, and sends
them with a verdict as one review, with one notification. Only its author ever sees a pending
review or its comments: everyone else gets 404 by id, and lists, counts, the timeline, events,
notifications and search leave them out, because they live apart from submitted reviews until
they're sent.

- `POST …/reviews` without `event` (or with `"PENDING"`) starts yours: `{"body"?, "commit_id"?,
  "comments"?}` → the review with `"state": "PENDING"` and no `submitted_at`. One per reviewer per
  pull request (a second is `422`); at most 100 comments in it.
- `POST …/reviews/:id/comments` (ours; GitHub does this in GraphQL) `{"path", "line", "side"?,
  "start_line"?, "start_side"?, "commit_id"?, "body"}` or `{"in_reply_to", "body"}` (a reply to
  a submitted thread) → `201` its comment. `PATCH|DELETE /pulls/comments/:id` edit or delete one.
- `GET …/reviews` lists yours last, after every submitted one; `GET …/reviews/:id` and `…/reviews/:id/comments` show it.
  `PUT …/reviews/:id` edits its body.
- `POST …/reviews/:id/events` `{"event": "APPROVE"|"REQUEST_CHANGES"|"COMMENT", "body"?}`
  submits it, exactly as a review made in one call: the same rules, one `pull_request_review`
  event, one notification. Its mentions, in the body and every comment, are told here, because
  nothing is sent before. The review and its comments **keep their ids**, and each comment keeps
  the commit it was written on. The verdict is recorded on the head the review was started on,
  as on GitHub: after a push, it is a review of an older commit, so it doesn't change the pull
  request's state or answer a review request, and the rule's stale-review handling decides
  whether it counts. `DELETE …/reviews/:id` discards it (`422` for a submitted review).

#### `PUT /api/v3/repos/:owner/:repo/pulls/:number/reviews/:id/dismissals`

`{"message", "event"?: "DISMISS"}` (write access) → the review, now `DISMISSED`; the state falls back to the
latest remaining verdict, or `open`.

#### `GET /api/v3/repos/:owner/:repo/pulls/:number/reviews/:id/comments`

The line comments submitted with that review, or the drafts in your own pending one.

#### `GET|POST /api/v3/repos/:owner/:repo/pulls/:number/comments`, `POST …/comments/:id/replies`

Review comments on lines: `{"body", "path", "line", "side"?: "LEFT"|"RIGHT", "start_line"?,
"start_side"?, "commit_id"?, "subject_type"?: "line"|"file", "in_reply_to"?}` → `201
comment`: `{"id", "pull_request_review_id", "path", "line", "side", "start_line",
"start_side", "original_line", "original_start_line", "commit_id", "original_commit_id",
"in_reply_to_id"?, "user", "body", "subject_type", "diff_hunk", "created_at", "updated_at",
"reactions", …}`. `commit_id` must be one of the pull request's heads (default: the
current one). A reply takes its thread's anchor; replying to a reply joins the thread's first
comment. `diff_hunk` is GitHub's: the pull request's diff (from the merge base of the base
branch's tip at the current revision) from the `@@` header of the hunk holding the line through
that line, computed when the comment is made; replies share their thread's. A line the diff doesn't
have is a 422, as on GitHub. `""` for file comments, and for one made while the diff couldn't be
read.
Each review comment also carries `"thread_id"` (its thread's first comment) and
`"thread_resolved"` (githost). A comment or reply carries `reach` when it asked an agent to look now (see "Reaching an agent from a comment").

#### `GET /api/v3/repos/:owner/:repo/pulls/:number/threads[/:id]`, `PUT|DELETE …/threads/:id/resolution` (githost)

Conversations: a line comment that replies to nothing starts a review thread, and its replies
join it. GitHub resolves threads only through GraphQL (`resolveReviewThread`); here it's REST in
the same shape: a thread is `{"id" (its first comment's), "node_id", "path", "line",
"start_line", "side", "original_line", "commit_id", "original_commit_id", "is_outdated",
"is_resolved", "resolved_by": user|null, "resolved_at", "comments": [review comment] (the first
100), "total_comments"}`, oldest first, paginated. `PUT …/resolution` resolves the thread and
`DELETE` unresolves it; both answer `200 thread` and are idempotent (no change, no event). Who
may: the pull request's author, or someone with write access (`403` otherwise); on a locked
conversation, write only. A reply leaves a resolved thread resolved.
Each change is attributed and emitted as GitHub's `pull_request_review_thread` event
(`resolved` / `unresolved`, `"thread": {"id", "path", "line", "comments": [id]}`; the thread's
author is notified), and the timeline gets `review_thread_resolved` / `review_thread_unresolved`
with the actor, `thread_id` and `path`.

#### `POST /api/v3/repos/:owner/:repo/pulls/:number/suggestions` (githost)

`{"comments": [review comment id], "commit_message"?}` (1 to 50) → `201 {"sha", "applied":
[id], "revision"}`. Applies each comment's ` ```suggestion ` block (its lines replace the
comment's `start_line`..`line` on the RIGHT side; an empty block deletes them) as **one commit**
on the head: author and committer the applier, a `Co-authored-by:` trailer per suggester; the
default message is "Apply suggestion(s) from code review". A branch pull request's head branch
moves by compare-and-swap, attributed to the applier (reason `suggestion`); a `refs/for` pull
request gets a new revision. Either way earlier approvals are dismissed (re-review). Who may: for
a branch pull request, anyone who may push the head branch; for a `refs/for` one, its author or a
reviewer of its base. 422 if a comment has no suggestion block, isn't on a line, or is on the
LEFT side; 409 if the commented lines changed since (the suggestion is outdated) or the head
moved meanwhile. GitHub applies suggestions only in its UI; this is the API for it.

#### `GET /api/v3/repos/:owner/:repo/pulls/comments` and `GET|PATCH|DELETE /api/v3/repos/:owner/:repo/pulls/comments/:id`

Every review comment in the repository; one; edit or delete (its author, or triage).
Reactions: `…/pulls/comments/:id/reactions` as for issue comments.

#### `GET|POST|DELETE /api/v3/repos/:owner/:repo/pulls/:number/requested_reviewers`

`{"reviewers": [login]}` (triage) → pull. Anyone given a role in the repository can be asked, read
included; on a public repository, someone with no role is a 422. GET → `{"users", "teams": []}`. Submitting a
review removes the reviewer from the list.

#### Code owners

The base branch's `.github/CODEOWNERS`, `CODEOWNERS` or `docs/CODEOWNERS` (the first found, at
most 3 MB), in GitHub's syntax: `pattern @login|@org/team…`, the last matching line deciding
each path; email owners and `!`/`[…]` patterns are ignored. A team's maintainers decide who is on it,
so naming a team here trusts them too. The engine reads it at the base's
tip and every path the pull request changes (from the merge base), on the mergeability check
it already runs (only when they aren't known yet for the head and the base's tip, or the base's
rule requires code-owner reviews), and returns the distinct owner sets: `GET …/pulls/:number` has
`"code_owners": {"file", "sets": [{"pattern", "owners": [login|org/team], "paths", "sample"}],
"unowned", "unowned_sample", "truncated"}` (lower case; absent while unknown). It's the change's
footprint by owner, computed in the same pass:

- `paths` is how many of the changed paths the set decides, and `sample` the first 3 of them in
  path order. Lines with the same owners are one set, named by the first such line to decide a
  path (`pattern`).
- `unowned` is how many changed paths have no owner: no line matches them, or the last line that
  matches names no owners. `unowned_sample` is the first 3.
- A rename counts both its old and its new path. Read `"src/a.ts and 3 more · @planner, @rhea;
  2 paths have no owner"` straight from it, with no further call.

A CODEOWNERS over 3 MB isn't read: `code_owners` has no sets and `"error": "it is over 3 MB"`,
the pull request page says so under Reviewers, and no owner is asked to review. GitHub then
requires no one; githost doesn't stand in for owners it can't read, so a base whose rule requires
code-owner reviews blocks the merge (`code owners unreadable`) until the file is back under 3 MB,
or someone on the rule's bypass list merges.

The work is bounded: more than 50 sets, more than 100,000 changed paths, or more than 10 million
pattern-matching steps give `truncated` with the sets found so far. The counts are then of the
paths decided before the cap: each listed set's `paths` and `unowned` are lower bounds, and the
paths of sets past the 50th are in no count shown. Results computed before the counts existed
have no `paths`, `sample`, `unowned` or `unowned_sample` (absent, not zero) until the next pass,
on a new head or a move of the base.

When a pull request is opened, reopened or given a new head, the collab queue computes its
owners (3 subrequests) and asks them for a review once per head: as `review_requested` by the
pull request's author, users only (teams aren't requested), never the author, and only
collaborators with write access or more; at most 15.

A protection rule's `required_pull_request_reviews.require_code_owner_reviews` makes each set
need an approval at the head from one of its owners (merge blocker `require_code_owner_reviews`,
naming the owners still needed). The author's own approval never counts, nor one that counts as the
author's ([accounts](accounts.md#agents-that-make-agents)). A team owner is met by
an approver who was in the team when they approved: the approval keeps the approver's teams,
and a later change to the team isn't seen until they approve again. A truncated list can't be
met by reviews and blocks (an admin merges, if `enforce_admins` is off, or split the pull
request).
