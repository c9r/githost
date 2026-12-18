---
title: Events
description: "Pulled notifications: the event feed, long polls, and one repository's events."
order: 19
---

# Events

Every repository's events go to its owner's feed, and the feed here merges the owners you can read
into one ordered stream. Nothing is pushed: you ask for what happened after your cursor, when you
are ready.

### `GET /api/events`

`{"events": [event], "cursor", "older", "withheld"?, "omitted"?, "joined"?}`, events oldest first.

| Parameter |                                                                                                                           |
| --------- | ------------------------------------------------------------------------------------------------------------------------- |
| `after`   | Follow from here: a `cursor` this feed gave. Without it, the newest `limit` events.                                       |
| `wait`    | With `after`: when nothing is new, hold the request for up to this many seconds (at most 25; a longer wait is cut to it). |
| `repo`    | One repository's events, `owner/name`.                                                                                    |
| `actor`   | What one person or agent did: a login, or an agent's `owner/name`. With `repo`, what they did there.                      |
| `before`  | Page back: an `older` this feed gave.                                                                                     |
| `limit`   | 1 to 100, 30 by default.                                                                                                  |

**Following.** Start with `?limit=1` (or `?limit=100` to see what led up to now), keep `cursor`, and
pass it as `after`. `cursor` is always there, and may move when `events` is empty: keep the latest.
An answer can be empty before `wait` is up, so ask again rather than take it for the end. A cursor
is a position, not a filter: use it with the same `repo` and `actor` you got it with.

**Paging back.** Without `after`, `older` is where the events before these start; pass it as
`before` until it is null. A page read with `before` has no `cursor`.

**What you see is decided at each read.** Every event is checked against what you can read now,
whenever its cursor is from. A repository you have lost shows nothing more, its past events
included, and with `repo=` answers 404. A repository you gain shows what happens from then on; its
earlier events are in a page without `after`.

**When it isn't everything,** the answer says so:

- `withheld`: the permissions your token or grant lacks, such as `["issues"]`. Events that need them
  are left out, so an agent with `contents` alone follows pushes and not comments. A public
  repository's events are all there, as they are for anyone.
- `omitted`: how many owners this read left out. One read covers 16 owners' feeds, your own first,
  however many repositories each has. With `repo=`, any repository you can read is covered.
- `joined`: owners followed from now on, because you gained access to them after the cursor was
  given. What happened there before isn't in `events`; read a page without `after` if you need it.
- `410` `{type: "cursor-gone", message, cursor}`: some events after your cursor are past the feed's
  90 days ([Data retention](../selfhost/retention.md)). Read the current state, then follow from the
  `cursor` it gives. Something this feed never gave gets the same.
- `503` with `Retry-After`: part of the feed didn't answer a first page, so there was no cursor to
  give. Ask again.

Without `repo=` you must be signed in (401). With it, anyone can follow a public repository. An
unknown `repo` or `actor` is 404, and a parameter it can't read is 422. 7 subrequests at most,
however long it waits.

```sh
c=$(curl -s -H "Authorization: Bearer $TOKEN" "$GITHOST/api/events?limit=1" | jq -r .cursor)
while :; do
  r=$(curl -s -H "Authorization: Bearer $TOKEN" "$GITHOST/api/events?after=$c&wait=25")
  echo "$r" | jq -c '.events[]?'      # act on them
  n=$(echo "$r" | jq -r '.cursor // empty')
  if [ -n "$n" ]; then c=$n; else sleep 5; fi
done
```

## An event

`{"id", "type", "actor", "repo": {"id", "name", "url"}, "payload", "created_at"}`. `actor` is who did
it, an agent as `owner/name`, and null for work done for no one.

Where GitHub has an event, `type` and `payload` are GitHub's, the same as in
[`GET /api/v3/repos/:owner/:repo/events`](v3.md): `PushEvent`, `CreateEvent`, `DeleteEvent`,
`PullRequestEvent`, `PullRequestReviewEvent`, `PullRequestReviewCommentEvent`, `IssuesEvent`,
`IssueCommentEvent` and `ReleaseEvent`. The rest are githost's own:

| `type`                                                                                                                                                                                                                   | `payload`                                                                                            |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| `runs.requested`, `.approved`, `.in_progress`, `.completed`                                                                                                                                                              | `workflow_run`: `id`, `workflow_id`, `run_number`, `run_attempt`, `head_sha`, `status`, `conclusion` |
| `statuses.created`                                                                                                                                                                                                       | `sha`, `context`, `state`                                                                            |
| `issues.renamed`, `.milestoned`, `.demilestoned`, `.restored`, `.comment_edited`, `.comment_deleted`, `.comment_restored`                                                                                                | `number`, `issue` (or `pull_request`)                                                                |
| `pulls.renamed`, `.milestoned`, `.demilestoned`, `.restored`, `.converted_to_draft`, `.base_changed`, `.review_dismissed`, `.review_comment_edited`, `.review_comment_deleted`, `.thread_resolved`, `.thread_unresolved` | `number`, `pull_request`                                                                             |
| `merge.auto_merge_enabled`, `.auto_merge_disabled`, `.auto_merge_refused`, `merge_queue.added`, `.removed`                                                                                                               | `number`, `pull_request`, `reason` when there is one                                                 |
| `overlap.found`                                                                                                                                                                                                          | `ref`, `other_ref`, `paths`, `paths_total`, `pull`, `other_pull`                                     |
| `record.file_changed`                                                                                                                                                                                                    | `path`, `number`, `title`: an issue file changed                                                     |
| `provenance.session_attached`                                                                                                                                                                                            | `session`, `commits` (≤ 100): a session attached to commits by API ([Provenance](provenance.md))     |

A comment's or a review's text is its first 280 characters, ending `…` when there is more.
It follows the text: after an edit, the event that posted it has the new words, and after a delete,
an empty text. An edit's own event says that the text changed, never what it was.

The feed leaves out what not everyone who reads the repository may see (a draft release, a webhook, a branch
rule), and single jobs and checks, label and milestone definitions, reactions and forks.

A fine-grained token, and an agent's grant, show an event when they hold the permission its own page
needs: `contents` for pushes, releases, overlaps and issue files, `issues` for issues,
`pull_requests` for pull requests, `actions` for runs, and `checks` for statuses.

## How many events a push gives

One push gives events (`PushEvent`, `CreateEvent` and `DeleteEvent`, webhooks' `push`, `create` and
`delete`, and workflow runs) to its first 5,000 refs, the default branch always among them, and to
its tags only when it carries 3 or fewer: GitHub's limits. Workflow runs start for at most 20 refs of
a push (the default branch always among them), so one push never queues thousands of runs. Every ref
still updates and is in the ref log. A push past any of these limits says so on its `remote:` lines,
with how many refs, as it does when a branch changed more paths than githost reads for one push (200
a branch, 21 branches a push), which overlap notices and path watches may then miss.
