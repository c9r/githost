---
title: Events
description: "Pulled notifications: the event feed, long polls, and one repository's events."
order: 19
---

# Events

Every repository keeps an append-only event log; the feed merges them, across the
repositories the caller can read, into one ordered stream. Nothing is pushed: a client asks
for what happened after its cursor when it is ready.

### `GET /api/events?after=<cursor>&limit=100&wait=<seconds>&repo=<name>&types=<t,t>`
→ `{"events": [event], "cursor"}`. Oldest first. Omit `after` to start from the beginning;
pass the returned `cursor` next time (it is opaque, and returned even when `events` is
empty). With `wait` (max 30), if there is nothing new the request is held until an event
arrives or `wait` seconds pass (at most 3 probes of the feed). `repo` and `types` filter.
Without `repo=`, `/api/events` and `/api/pulls` cover what the caller holds
a role on, across their orgs; with `repo=`, any public repository's are readable by anyone. There
is no instance-wide feed. `limit` is at most 1000. `last=N` (max 1000) instead returns the
newest N matching events, oldest first, with the cursor at the head, so a UI can open on recent
activity and then poll `after=cursor` (ignores `wait`). With `last`, `before=<id>` returns the
newest N before that event, to page back through the feed (Activity's Older).

The feed keeps 90 days ([Data retention](../selfhost/retention.md)), and its rows are slim: who did what, where. Text is
cut to 280 characters (ending `…`), a nested object keeps what identifies it (`id`, `number`,
`login`, `name`, `full_name`, `tag_name`, `title`, `state`, `merged`, `status`, `conclusion`,
`url`, `reason`, `type`, `sha`, `ref`, `head_branch`, `head_sha`, `at`, and its own objects' so reduced), lists
keep 5 items (the first four and the last), and `notify` keeps 20 participants and its subject. A comment's or review's
text follows it: after an edit, the event that posted it has the new words, and after a delete, none. An
edit's own event says that the text changed, never what it was. The whole payload is
the repository's: `GET /api/v3/repos/:owner/:repo/events` has its newest 300 events of the last
90 days, as GitHub's event list. An `after` older than the window gets `410`
`{message, cursor, documentation_url}`: some events after it have expired. Read the current
state, then follow the feed from the returned `cursor`. A cursor is a position in one feed:
the caller's own (without `repo=`) or the repository owner's (with it). A cursor from another
feed gets the same `410`, as does one stored before the feeds moved from one index to one per
org or user (ARCHITECTURE.md, "Tenant"). Site administrators and the administrator
token read the built-in `acceptance` org's feed.

Every `GET` works with only the `githost_session` cookie, so browsers can load the feed and
`raw` links directly.

### `GET /api/repos/:repo/events?after=…` — the same, for one repository.

**Event**: `{"id", "cursor", "at", "repo", "agent", "kind", "type", …}` with, per type:

| type | extra fields |
|---|---|
| `ref.updated` | `ref`, `old`, `new`, `reason` (a branch or tag; a pull request's head is its `pull_request` event) |
| `issues`, `pull_request`, `issue_comment`, `pull_request_review`, `pull_request_review_comment`, `label`, `milestone`, `reaction` | `action`, `number`, `title`, `pull`, `notify`, and per action (see "Issues and pull requests") |
| `release` | `action` (GitHub's: `created`, `published`, `released`, `prereleased`, `edited` with `changes: {name?, body?, tag_name?: {from}}`, `unpublished`, `deleted`), `release` (the release's identity in the feed: `id`, `name`, `tag_name`, `url`; the full object in the repository's events). While a release is a draft it gets only `created`, `edited` and `deleted` (making one a draft again is `unpublished`); publishing (on create or by `PATCH draft: false`) adds `published` and then `released` or `prereleased`, and notifies the repository's watchers (subject `Release`). Assets have no events (as on GitHub): the release object lists them. |
| `fork` (in the parent) | `forkee`: the new repository (`full_name`, `fork: true`, `default_branch`, `parent`, …) |

One push gives events (`ref.updated`, and with it webhooks' `push`, `create` and `delete`, and
workflow runs) to its first 5,000 refs, the default branch always among them, and to its tags only
when it carries 3 or fewer: GitHub's limits. Workflow runs start for at most 20 refs of a push
(the default branch always among them): the others' push events carry `workflows_skipped: true`
(ours), so one push never queues thousands of runs. Every ref still updates and is in the ref log.
A push past any of these limits says so on its `remote:` lines, with how many refs, as it does
when a branch changed more paths than githost reads for one push (200 a branch, 21 branches a
push), which overlap notices and path watches may then miss.

`agent`/`kind` is who caused the event. A merge produces `pull_request` (`action: "closed"`,
`merged: true`, `merge_commit_sha`, `merge_method`) and `ref.updated` (reason `merge`) for the
base branch. A refs/for push produces `pull_request` (`opened`, or `synchronize` with
`revision`) and no `ref.updated`: the head lives at `refs/pull/<n>/head`.

The feed has only these names for pull request actions: older event types from before pull
requests are never served, whatever `types` names (CHANGELOG.md, v0.2.0, has the old names and
their twins).

`number` is the pull request's number. A release that creates its tag produces `ref.updated` (reason
`release`) too. Webhooks (`…/hooks`, `events: ["release"]` or `["fork"]`) get the same payloads plus
`repository` and `sender`.
