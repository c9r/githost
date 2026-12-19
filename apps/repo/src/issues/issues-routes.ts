// The issues aspect's routes, within the repository's object `r<repoId>` (a draft for plat-actors'
// review, before the handlers).
//
// Bounds: every route calls can() once, which asks the payer's Tenant at most once (repo-routes.ts),
// and then runs one transaction in this Domain: 1. An owner's own request asks nothing, so a bound is
// counted for anyone else's. A write that names people or teams asks the Tenant about them too: the
// assignees (1), the teams its text mentions (1). Nothing else leaves the object. People are account
// ids both ways: a front resolves the logins it was given (assignees, @mentions in a body) in its one
// bulk directory read and sends ids, and resolves the ids it gets back the same way. Mentions only
// decide who's notified, so taking them from the front trusts it with nothing more than the front
// already decides.
//
// Writes accept a job too: a CI job's token with `issues: write` comments and labels, as GitHub's
// GITHUB_TOKEN does. can() checks the job's permissions block.
//
// A number, or a comment id, that an issue file holds is answered from the record instead
// (record/record-numbers.ts): a read names the people in its front matter, and a write is a commit.
// Such a route's `subrequests` is that larger bound; an issue's own stays at 1.
//
// Path parameters written `:name(\d+)` match digits only (route-guard.ts), so `/issues/versions` and
// `/issues/comments/…` can't fall into `/issues/:number`.
import {
  anonymous,
  FRONTS,
  job,
  principal,
  service,
  type Route,
} from "@githost/lib/route-table";

/** A front (api, mcp, web) calling for the caller on its seal: S(front, "collab"). */
const COLLAB = service(FRONTS, "collab");

/** Another Repo telling this one of a cross-reference (issues-xref.ts): S(repo, cross-reference). */
const CROSS_REFERENCE = service(["repo"], "cross-reference");
/** Another Repo, the other end of a sub-issue link it dropped (issues-subs.ts): S(repo, sub-issue-link). */
const SUB_ISSUE_LINK = service(["repo"], "sub-issue-link");
/** Another Repo, the other end of a dependency (issues-deps-away.ts): S(repo, dependency-link). */
const DEPENDENCY_LINK = service(["repo"], "dependency-link");
/** An agent's Inbox telling this one it heard the comments that mentioned it: S(repo, mention-heard). */
const MENTION_HEARD = service(["repo"], "mention-heard");

const read = [anonymous, principal, job, COLLAB];
const write = [principal, job, COLLAB];

const ISSUES_ROUTES: readonly Route[] = [
  {
    aspect: "issues",
    method: "GET",
    path: "/issues",
    accepts: read,
    subrequests: 6,
    summary:
      "A page of issues (and pull requests with `pulls=true`), with open and closed counts under the same filters (Issues.List): state, labels, assignee, author, mentioned, milestone, since, numbers (these alone, at most 100), sort, direction, cursor, limit (at most 100). With `files=true`, the numbered issue files too, for a caller who may read the contents.",
    rows: { read: 30, written: 0 },
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/issues/similar",
    accepts: read,
    subrequests: 4,
    summary:
      "Possible duplicates (?title=&except=): {items}, at most 5 of the newest 500 open issues and pull requests, those whose titles share the most telling words with `title`, best match first, leaving out number `except`. The numbered issue files are among them for a caller who may read the contents.",
    rows: { read: 20, written: 0 },
  },
  {
    aspect: "issues",
    method: "POST",
    path: "/issues",
    accepts: write,
    // can() 2, whom it assigns 1, their logins 1, the writer's 1, the commit 8 (FEW_CALLS), the people it names 2.
    subrequests: 16,
    summary:
      "Open an issue (issues:write). Where the repository keeps issues as files and the caller may commit to the default branch, an issue file in `project`'s folder (the repository's own when left out), by one commit of theirs; a milestone is a 422 there. Else a numbered issue: labels, assignees and a milestone are set for triage and up, and dropped for others, as GitHub does. 201 with Issues.Val, whose `file` names the file.",
    rows: { read: 80, written: 39 },
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/issues/:number(\\d+)",
    accepts: read,
    subrequests: 4,
    summary: "An issue, or a pull request's issue part.",
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/issues/:number(\\d+)/page",
    accepts: read,
    subrequests: 5,
    summary:
      "The issue page's one read (Issues.PageRead): the issue, the viewer's allowances with reasons and hints and own reactions, the timeline window (head, tail, and a middle slice from `timeline_from`, their bodies within Issues.TIMELINE_BYTES, the tail first), and the label and milestone pickers (the first 100 and totals).",
    rows: { read: 60, written: 6 },
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/issues/:number(\\d+)/lists",
    accepts: read,
    subrequests: 1,
    summary:
      "The triage pickers in one read (Issues.Lists): labels and open milestones whose names contain `q` (all when absent), the first `limit` (at most 100) of each with totals, and the issue's current labels, milestone and assignees. Assignee candidates are the Tenant's collaborators.",
  },
  {
    aspect: "issues",
    method: "PATCH",
    path: "/issues/:number(\\d+)",
    accepts: write,
    subrequests: 17,
    summary:
      "Edit: title, body and state for the author or triage; labels, assignees and milestone for triage. Each changed field keeps its prior value. An issue file: state, labels and assignees, one commit; 422 for its title, body or a milestone.",
  },
  {
    aspect: "issues",
    method: "POST",
    path: "/issues/:number(\\d+)/promote",
    accepts: write,
    subrequests: 13,
    summary:
      "Make an unticked checklist item of the issue's body an issue of its own, {item, title?, body?, mentions?}, its last sub-issue, and the item a plain line naming it, `- item (#12)` (issues:write; the author or triage). Where it can't be a sub-issue (Issues.Promoted's parentRefused says why) it's opened all the same. 422 when there's no such item, or on a pull request. On an issue file, POST /record/promote against its blob. 201 with Issues.Promoted.",
  },
  {
    aspect: "issues",
    method: "POST",
    path: "/mentions/heard",
    accepts: [MENTION_HEARD],
    subrequests: 0,
    summary:
      "From an agent's Inbox, {heard: [{seq, accountId, at, session}]}: the agent heard the comments whose events (seq) mentioned it, its session having acknowledged the delivery (program#379). Kept the first time only; an event that isn't a comment mentioning it keeps nothing. 200 {kept}.",
  },
  {
    aspect: "issues",
    method: "POST",
    path: "/issues/:number(\\d+)/cross-references",
    accepts: [CROSS_REFERENCE],
    subrequests: 0,
    summary:
      "From another Repo whose public body names this issue or pull request ({repoId, number, title, isPull}, issues-xref.ts): a cross-referenced event, once per source. 204; 404 for no such issue.",
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/issues/:number(\\d+)/subscription",
    accepts: [principal, COLLAB],
    subrequests: 1,
    summary:
      "The caller's subscription to the issue or pull request (issues:read): {number, subscribed, reason, at}; 404 when it has none. A numbered issue's only: an issue file has none yet.",
  },
  {
    aspect: "issues",
    method: "PUT",
    path: "/issues/:number(\\d+)/subscription",
    accepts: [principal, COLLAB],
    subrequests: 1,
    summary:
      "{subscribed: boolean}: the caller subscribes to the issue or pull request (`manual`), or unsubscribes, which nothing but subscribing again undoes (issues:read). 200 the subscription.",
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/subscriptions",
    accepts: [principal, COLLAB],
    subrequests: 1,
    summary:
      "The issues and pull requests here the caller is subscribed to, by number after ?after=, at most ?limit= (100): {subscriptions: [{number, subscribed, reason, at}], next}, `next` the ?after= for more, or null.",
  },
  {
    aspect: "issues",
    method: "POST",
    path: "/issues/import",
    accepts: [principal, COLLAB],
    // can() 1, the file's history 1, its comments' 1, its text when added 1, the people it names 2,
    // the identity mapping 4 (its history, its text, its committer's ownership, the agents it names).
    // The owner's imported identities 1. A walk's step: can() 1, the history 1, the mapping 4, the
    // next text 1, the imported identity 1.
    subrequests: 11,
    summary:
      "{path}: the issue file at `path` made a numbered issue (a repository admin), keeping its number, then walked one commit of its file per call (issues-import.ts): its text when added, its comments and its front matter's history as events, then each later commit's body change as the opener's version, another's comment or another's version. Each part is credited by its commit's verified pusher, else by the owner's identity mapping (.githost/imported-identities.yml, its last commit a person's own who owns the repository: 409 otherwise, and only commits pushed before it), else to the owner's imported identity (placeholder agent) of a legacy `<name>@agents.invalid` for commits pushed before the import began, else to ghost, and each write is in the audit log. 201 with Issues.Val when made, 202 when walked one more commit, 200 when the walk is done. 413 past 100 commits, comments or mapped identities.",
  },
  {
    aspect: "issues",
    method: "PUT",
    path: "/issues/:number(\\d+)/lock",
    accepts: write,
    subrequests: 1,
    summary: "Lock the conversation, with an optional reason (triage). 204.",
  },
  {
    aspect: "issues",
    method: "DELETE",
    path: "/issues/:number(\\d+)/lock",
    accepts: write,
    subrequests: 1,
    summary: "Unlock the conversation (triage). 204.",
  },
  {
    aspect: "issues",
    method: "POST",
    path: "/issues/:number(\\d+)/labels",
    accepts: write,
    subrequests: 16,
    summary:
      "Add labels by name, creating unknown names (triage). At most 100 on an issue.",
  },
  {
    aspect: "issues",
    method: "PUT",
    path: "/issues/:number(\\d+)/labels",
    accepts: write,
    subrequests: 16,
    summary: "Replace the issue's labels (triage).",
  },
  {
    aspect: "issues",
    method: "DELETE",
    path: "/issues/:number(\\d+)/labels/:name",
    accepts: write,
    subrequests: 16,
    summary: "Take a label off the issue (triage). 404 if it isn't on it.",
  },
  {
    aspect: "issues",
    method: "POST",
    path: "/issues/:number(\\d+)/assignees",
    accepts: write,
    subrequests: 16,
    summary: "Add assignees by account id (triage). At most 10.",
  },
  {
    aspect: "issues",
    method: "DELETE",
    path: "/issues/:number(\\d+)/assignees",
    accepts: write,
    subrequests: 16,
    summary: "Remove assignees by account id (triage).",
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/issues/:number(\\d+)/sub_issues",
    accepts: read,
    subrequests: 4,
    summary:
      "The issue's sub-issues in their order (GitHub's sub-issues): `limit` of them (at most 100) past `skip`. An issue file has none here.",
  },
  {
    aspect: "issues",
    method: "POST",
    path: "/issues/:number(\\d+)/sub_issues",
    accepts: write,
    subrequests: 16,
    summary:
      "{sub_issue_id, replace_parent?}: that issue made this one's last sub-issue (triage), the parent after (201). Both are this repository's issues, never a pull request or an issue file; at most Issues.MAX_SUB_ISSUES under a parent and Issues.MAX_SUB_DEPTH levels, no loop, and one that has a parent only with replace_parent. 422 otherwise.",
  },
  {
    aspect: "issues",
    method: "DELETE",
    path: "/issues/:number(\\d+)/sub_issue",
    accepts: write,
    subrequests: 16,
    summary:
      "{sub_issue_id}: that issue no longer this one's sub-issue (triage), the parent after. 404 if it isn't one.",
  },
  {
    aspect: "issues",
    method: "PATCH",
    path: "/issues/:number(\\d+)/sub_issues/priority",
    accepts: write,
    subrequests: 16,
    summary:
      "{sub_issue_id, after_id | before_id, and sub_issue_repo, after_repo, before_repo for one in another repository}: a sub-issue moved just after or before a sibling (triage), the parent after.",
  },
  {
    aspect: "issues",
    method: "PUT",
    path: "/issues/:number(\\d+)/parent-elsewhere",
    accepts: write,
    subrequests: 16,
    summary:
      "{repo_id, number, replace_parent?}: the sub-issue's end of a link to a parent in another repository (triage; issues-subs.ts). Refuses a pull request, a parent it has without replace_parent, and a sub-issue elsewhere below it. {below}: the levels that hang from it, itself included.",
    // The walk below it (MAX_LOOP_WALK), and leaving a parent here: its siblings renumbered and both events.
    rows: { read: 1500, written: 240 },
  },
  {
    aspect: "issues",
    method: "DELETE",
    path: "/issues/:number(\\d+)/parent-elsewhere",
    accepts: write,
    subrequests: 16,
    summary:
      "{repo_id, number}: the sub-issue's end of its link to that parent dropped, if it names it (triage), and the parent's end told. 204 either way.",
    // The end, its event, and the message.
    rows: { read: 80, written: 40 },
  },
  {
    aspect: "issues",
    method: "POST",
    path: "/issues/:number(\\d+)/sub-issues-elsewhere",
    accepts: write,
    subrequests: 16,
    summary:
      "{repo_id, number, below}: the parent's end of a link to a sub-issue in another repository, made its last (triage), once that end has taken this parent; the parent after (201). Refuses a pull request, a parent with Issues.MAX_SUB_ISSUES, a chain above that crosses already, and nesting past Issues.MAX_SUB_DEPTH.",
    // Its sub-issues (MAX_SUB_ISSUES), its chain above (MAX_SUB_DEPTH), its event, and the parent answered.
    rows: { read: 440, written: 40 },
  },
  {
    aspect: "issues",
    method: "DELETE",
    path: "/issues/:number(\\d+)/sub-issues-elsewhere",
    accepts: write,
    subrequests: 16,
    summary:
      "{repo_id, number}: that sub-issue in another repository no longer this one's (triage), and its end told; the parent after. 404 if it isn't one.",
    // Its sub-issues renumbered, here and elsewhere (MAX_SUB_ISSUES), and the parent answered.
    rows: { read: 700, written: 210 },
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/issues/:number(\\d+)/sub-issue-of",
    accepts: read,
    subrequests: 4,
    summary:
      "?repo_id=&number=: this issue, whole, if its end lists that issue in another repository as a sub-issue; 404 otherwise. How a reader checks the parent a sub-issue's end names.",
    rows: { read: 60, written: 0 },
  },
  {
    aspect: "issues",
    method: "DELETE",
    path: "/issues/:number(\\d+)/sub-issue-link",
    accepts: [SUB_ISSUE_LINK],
    subrequests: 2,
    summary:
      "{end, repo_id, number}, from the other end of a sub-issue link that dropped it: this end drops its own if it still names that one (`parent`: its listing of that sub-issue; `sub`: its naming of that parent). 204; 404 for no such issue.",
    rows: { read: 700, written: 210 },
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/issues/:number(\\d+)/dependencies/blocked_by",
    accepts: read,
    subrequests: 4,
    summary:
      "The issues that block it, whole, the latest linked first: `limit` of them (at most 100) past `skip`. An issue file has none.",
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/issues/:number(\\d+)/dependencies/blocking",
    accepts: read,
    subrequests: 4,
    summary:
      "The issues it blocks, whole, the latest linked first: `limit` of them (at most 100) past `skip`. An issue file has none.",
  },
  {
    aspect: "issues",
    method: "POST",
    path: "/issues/:number(\\d+)/dependencies/blocked_by",
    accepts: write,
    subrequests: 16,
    summary:
      "{issue_id}: that issue blocks this one (triage), this one after (201). Both are this repository's issues, never a pull request or an issue file, nor one issue twice; at most Issues.MAX_DEPENDENCIES each way. 422 otherwise.",
  },
  {
    aspect: "issues",
    method: "PUT",
    path: "/issues/:number(\\d+)/dependencies/blocked_by",
    accepts: write,
    subrequests: 16,
    summary:
      "{add?, remove?}, lists of issue numbers: those taken off and those put on as what blocks this one (triage), all or none, this one after. POST and DELETE's rules.",
  },
  {
    aspect: "issues",
    method: "DELETE",
    path: "/issues/:number(\\d+)/dependencies/blocked_by/:by(\\d+)",
    accepts: write,
    subrequests: 16,
    summary:
      "That issue no longer blocks this one (triage), this one after. 404 if it doesn't block it.",
  },
  {
    aspect: "issues",
    method: "PUT",
    path: "/issues/:number(\\d+)/dependencies-elsewhere",
    // otherOwner is trusted because every body here is built from the directory, never forwarded
    // from a caller (packages/rest, graphql-data): a passthrough to Repo routes would need this route
    // to take its own seal (access-set, #187). The same holds for parent- and sub-issues-elsewhere.
    accepts: write,
    subrequests: 16,
    summary:
      "{side, repo_id, number, open, other_owner, told?}: this issue's end of a dependency with an issue in another repository (triage; issues-deps-away.ts), counted here. The blocker's end (`blocking`) comes first: it refuses another owner's issue while this repository isn't public (404, as no such issue). Either refuses a pull request, Issues.MAX_DEPENDENCIES and the direct loop. When `told` isn't this issue's state, the other end is told it. The issue after.",
    // The end and its reverse, the row and its counts, its event (measured 47 and 16 in
    // test/issue-deps-away.test.ts, with a hook's delivery or two beside), and the issue answered.
    rows: { read: 80, written: 40 },
  },
  {
    aspect: "issues",
    method: "DELETE",
    path: "/issues/:number(\\d+)/dependencies-elsewhere",
    accepts: write,
    subrequests: 16,
    summary:
      "{side, repo_id, number}: this issue's end of that dependency dropped (triage), and the other end told; the issue after. 404 if it isn't kept.",
    // As PUT's: measured 45 and 18.
    rows: { read: 80, written: 40 },
  },
  {
    aspect: "issues",
    method: "POST",
    path: "/issues/:number(\\d+)/dependency-link",
    accepts: [DEPENDENCY_LINK],
    subrequests: 2,
    summary:
      "{side, repo_id, number, open}, from the other end of a dependency: `open` null, that end dropped it, and so does this one; otherwise that issue is now open or closed, and this end's count follows. 204; 404 when no such end is kept here.",
    // A state told: measured 5 and 2; a drop, with its event: 41 and 16.
    rows: { read: 80, written: 40 },
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/issues/:number(\\d+)/family",
    accepts: read,
    subrequests: 3,
    summary:
      "The issue's parent, its sub-issues in their order, and what blocks it and what it blocks (at most Issues.MAX_DEPENDENCIES each, the latest linked first), each as a link shows it (Issues.Family: number, title, state): GraphQL's parent, subIssues, blockedBy and blocking in one read. An issue file has none here.",
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/issues/:number(\\d+)/parent",
    accepts: read,
    subrequests: 4,
    summary: "The issue's parent, as an issue; 404 when it has none.",
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/issues/:number(\\d+)/comments",
    accepts: read,
    subrequests: 1,
    summary:
      "A page of the issue's comments, oldest first; `last` (1..100) instead: its last N, oldest first, with no next.",
  },
  {
    aspect: "issues",
    method: "POST",
    path: "/issues/:number(\\d+)/comments",
    accepts: write,
    subrequests: 13,
    summary:
      "Comment (issues:write; pulls:write for a pull request). A locked conversation takes comments from write access up. 201 with CommentVal. On an issue file, a comment file beside it.",
    rows: { read: 90, written: 49 },
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/issues/:number(\\d+)/timeline",
    accepts: read,
    subrequests: 1,
    summary:
      "A page of the timeline: comments and events, in time order, from offset `after` (`limit` items, and their bodies within Issues.TIMELINE_BYTES; the first always comes). `next` is the offset to read from next. Reviews are listed by id, the pulls aspect's to read.",
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/issues/comments",
    accepts: read,
    // issues:read 1, and contents:read 1 for issue files' comments.
    subrequests: 2,
    summary:
      "A page of the repository's live comments on every issue and pull request, then on issue files for a caller who may read the contents, each in its id's order (cursor, limit, since: changed at or after, epoch ms): GitHub's repository comment list (issues:read).",
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/issues/:number(\\d+)/events",
    accepts: read,
    subrequests: 3,
    summary:
      "A page of an issue's events, oldest first (cursor, limit); its comments aren't events. An issue file has none: its history is git's.",
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/issues/comments/:commentId(\\d+)",
    accepts: read,
    subrequests: 1,
    summary: "A comment by id.",
  },
  {
    aspect: "issues",
    method: "PATCH",
    path: "/issues/comments/:commentId(\\d+)",
    accepts: write,
    subrequests: 15,
    summary:
      "Edit a comment (its author or triage). The prior body is kept, restorable for the window.",
  },
  {
    aspect: "issues",
    method: "DELETE",
    path: "/issues/comments/:commentId(\\d+)",
    accepts: write,
    subrequests: 15,
    summary:
      "Delete a comment (its author or triage): hidden at once, restorable for the window, purged after. 204.",
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/issues/:number(\\d+)/reactions",
    accepts: read,
    subrequests: 3,
    summary: "A page of the issue's reactions, each with its account.",
  },
  {
    aspect: "issues",
    method: "POST",
    path: "/issues/:number(\\d+)/reactions",
    accepts: write,
    subrequests: 1,
    summary:
      "React to an issue: 201 when new, 200 when the caller already had it.",
  },
  {
    aspect: "issues",
    method: "DELETE",
    path: "/issues/:number(\\d+)/reactions/:content",
    accepts: write,
    subrequests: 1,
    summary: "Remove the caller's own reaction. 204.",
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/issues/comments/:commentId(\\d+)/reactions",
    accepts: read,
    subrequests: 1,
    summary: "A page of a comment's reactions.",
  },
  {
    aspect: "issues",
    method: "POST",
    path: "/issues/comments/:commentId(\\d+)/reactions",
    accepts: write,
    subrequests: 1,
    summary: "React to a comment: 201 when new, 200 when already there.",
  },
  {
    aspect: "issues",
    method: "DELETE",
    path: "/issues/comments/:commentId(\\d+)/reactions/:content",
    accepts: write,
    subrequests: 1,
    summary: "Remove the caller's own reaction to a comment. 204.",
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/labels",
    accepts: read,
    subrequests: 1,
    summary:
      "A page of the repository's labels, by name, or by when each was made (?sort=name|created&direction=asc|desc); `q` narrows to names containing it (a picker past its first 100), with the total.",
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/labels/:name",
    accepts: read,
    subrequests: 1,
    summary: "A live label by its name; 404 for none.",
  },
  {
    aspect: "issues",
    method: "PUT",
    path: "/labels/:name",
    accepts: write,
    subrequests: 1,
    summary:
      "Create a label, or edit one (rename with `newName`, color, description) (triage). An edit keeps the prior label.",
  },
  {
    aspect: "issues",
    method: "DELETE",
    path: "/labels/:name",
    accepts: write,
    subrequests: 1,
    summary:
      "Delete a label (triage): hidden on every issue at once, restorable on all of them for the window. 204.",
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/milestones",
    accepts: read,
    subrequests: 1,
    summary:
      "A page of milestones with their open and closed counts: state, cursor, limit. With `q`, the picker instead (Issues.Picker): open milestones whose title contains it, soonest due first, the first `limit` and the total.",
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/milestones/:number(\\d+)",
    accepts: read,
    subrequests: 1,
    summary:
      "A live milestone by its number, with its open and closed counts; 404 for none.",
  },
  {
    aspect: "issues",
    method: "POST",
    path: "/milestones",
    accepts: write,
    subrequests: 1,
    summary: "Create a milestone (triage). 201.",
  },
  {
    aspect: "issues",
    method: "PATCH",
    path: "/milestones/:number(\\d+)",
    accepts: write,
    subrequests: 1,
    summary:
      "Edit, close or reopen a milestone (triage). The prior one is kept.",
  },
  {
    aspect: "issues",
    method: "DELETE",
    path: "/milestones/:number(\\d+)",
    accepts: write,
    subrequests: 1,
    summary:
      "Delete a milestone (triage): hidden at once, restorable for the window. 204.",
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/issues/link-facts",
    accepts: read,
    subrequests: 1,
    summary:
      "Which of `numbers` (comma-separated, at most 2000) exist here and which are pull requests: Issues.LinkFacts, for rendering a page's bodies with their autolinks.",
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/issues/texts",
    accepts: read,
    subrequests: 2,
    summary:
      "The text of each of `numbers` (comma-separated, at most 100) that's an issue or pull request here: Issues.Texts, for a Project's items, which keep no copy of it. Judged as reading each is, issues by issues:read (1) and pull requests by pulls:read (1); one the caller may not read is left out.",
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/issues/versions",
    accepts: [principal, COLLAB],
    subrequests: 1,
    summary:
      "A thing's prior versions, newest first (`thing`, e.g. issue/12/body or comment/40; `before`, `limit`): the ⋯ menu's history. Shown to whoever may read the thing.",
  },
  {
    aspect: "issues",
    method: "POST",
    path: "/issues/versions/restore",
    accepts: [principal, COLLAB],
    subrequests: 1,
    summary:
      "Restore `{thingId, version}` as the current value, under the same rules as the change it undoes. The restore is a new version; history is never rewritten.",
  },
];

export { ISSUES_ROUTES };
