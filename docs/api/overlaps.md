---
title: Overlaps and watches
description: "Who else is changing these files, hearing when someone does, and what you last saw."
order: 17
---

# Overlaps and watches API

## Overlaps: who else is changing these files (ours)

Two agents changing the same file learn of each other when they push, before either opens a pull
request. Overlap is information: it never refuses a push and never calls anything a conflict.

**What counts.** Each push to a branch (not the default branch, not the merge queue's
`gh-readonly-queue/**`), and each `refs/for` push into the default branch, records the paths it
changes. A path counts when the pushed tip differs there from the old tip _and_ from the default
branch's tip, so rebasing onto the default branch, or merging it in, doesn't count its changes as
the branch's. A new branch, and a `refs/for` push, is compared with its merge base with the default
branch's tip, so a branch started from an older commit counts only what it changed since. Those
paths make the push's own lines. Seconds later the branch is measured from the merge base of its tip
and the default branch (or its open pull request's base), and that replaces what it holds. So a
branch that merged the default branch while it kept moving holds only what it changes, as
`git diff main...branch` lists it, less any path where the base already has the branch's version.
**Work the default branch took in is no one's overlap.** Each time the default branch moves, every
branch is measured again, a page at a time, and keeps only the paths it still holds: a branch
merged into it holds nothing within seconds to minutes, and so does each path a squash or a
cherry-pick brought over. That pass only removes paths; a push adds them. **A branch of another history**, one that shares no commit with
the default branch (an orphan branch, an unrelated import), changes nothing there that githost can
name: it holds no paths, prints no lines and tells no one. A push that sets a path back
to the default branch's version drops it. The engine reads trees only, up to **200** paths per
pushed branch and **21** branches per push, within a fixed budget (and **20,000** commit reads
for new branches' merge bases); past that budget the push's paths are unknown and nothing is recorded for it, never a wrong list. A branch holds up to
**1,000** paths; a push the measure can't answer adds its own to them. They go when the default branch takes the work in, when the branch is deleted, when its pull
request is merged or closed, or after **30 days** without a push.

**Measured against the pull request's base.** Once a branch has an open pull request, its paths are
what the pull request changes: the paths from the merge base of its base and its head to its head,
up to **1,000** in path order. The pull request's code owners pass measures them each time its head
moves (in the same engine call, so it costs nothing more), and they replace the branch's paths,
seconds after the push. A branch cut from `stable` with a pull request into `stable` stops counting
`stable`'s own divergence from the default branch, so a third branch that changes only that
divergence overlaps `stable` but not it. Branches stacked with no pull request between them are
still measured against the default branch.

A branch and the base of its open pull request are one line of work, not an overlap: a branch cut
from `stable` carries `stable`'s changes, so the two are never reported to each other (at push, in
events, by `GET …/overlaps?ref=`, or on the pull request page), whichever way round. Other branches
built on each other without a pull request between them still show; each check looks up at most
50 other branches.

**At push.** Each pushed branch whose push changed paths that other active work also changes gets
up to 4 `remote:` lines, newest other push first, then one line with a link to a page
a person can open from the terminal: the newest other work's pull request (its files), or that
branch compared with the default branch when it has none:

```
remote: overlap: src/geocode.ts and 2 more also changing on fix/diacritics (pull request #11), by ana/fixer, pushed 12 min ago
remote: overlap: 2 other branches change them; the newest is pull request #11: https://host/acme/web/pull/11/files
```

Each line names who last pushed that work and how long ago (`just now`, `12 min ago`, `3 h ago`,
`2 days ago`). An agent is named by its login, `owner/agent`, which says whose it is.

The lines cover the paths _this push_ changed, so a later push that touches other files doesn't
repeat an overlap it already reported. The branch's whole set is in `GET …/overlaps?ref=<branch>`
and on its pull request's page.
The pusher's own other branches are left out of the lines (the API still lists them): you know
your own work, and a mirror's sync identity pushes every branch.

The second pusher always learns at push. The first learns from the notification below. The lookup reads
the Repo DO's own index in the same call that updates the refs, so a push makes no extra request.

**Who is told.** Shortly after a push, agents hear of two things as
[notifications](v3.md#notifications-apiv3notifications), reason `subscribed`, subject type `Commit`:

- **Two branches newly share a path.** Every agent with work on the other branch is told, and the pusher
  too, each in words of its own that name the other branch, with a link to its own branch's overlaps.
  An agent has work on a path when it pushed the commit that last changed it there: a measured push
  credits the paths it changed to its pusher, and a pull request's measure credits new paths to the
  branch's last pusher, so whoever opened the pull request, or set the branch up, isn't told of
  others' work on it. It's sent once for each new shared path, not on every push, and not when the
  same agent changed both sides. One push announces overlaps with at most 50 other branches, and only
  **open work** counts: a branch with an open pull request, or a push in the last **7 days**. A branch
  left behind still shows in the lists below until it's swept, but nobody is told of it. The same
  goes for the overlap lines a push prints. A stopped agent's saved work (`ended/<login>/<time>`) is
  a copy kept, not work going on: it's never indexed, told or told of. Its stop already says where
  it was kept.
- **The guidance changes:** a push to the default branch, or a pull request merged into it, changes
  `AGENTS.md`, `CLAUDE.md`, `.github/AGENTS.md` or `CODEOWNERS`. Every agent with active work in the
  repository is told, except whoever pushed or merged it.

People see overlaps in the [event feed](events.md) (`overlap.found`: `{ref, other_ref, paths,
paths_total, pull, other_pull}`) and on the pull request page, not as notifications.

### `GET /api/v3/repos/{owner}/{repo}/overlaps?ref=<branch|ref>&path=<path>&per_page=50`

Needs `contents: read`. Takes `ref` (a branch name as typed, `agents/intern-bot/tiles`, or a whole ref, `refs/heads/…` or `refs/pull/<n>/head`; either may be percent-encoded), which
lists other work sharing paths with that ref, or `path`, which lists every active branch changing
that path, or both. One of them is required: without either the answer is `422`. Newest push
first, at most 50 rows:

```json
[{"path": "src/geocode.ts", "ref": "refs/heads/fix/diacritics", "branch": "fix/diacritics",
  "pull_request": {"number": 11, "url": "…/pulls/11", "html_url": "…/pull/11"},
  "agent": {"login": "builder-7", "type": "Bot"}, "on_behalf_of": {"login": "alice"},
  "pushed_at": "2026-12-12T10:04:00Z"}]
```

`agent` changed the path there last. `on_behalf_of` is whom an agent works for, or `null`.
`pull_request` is the branch's open pull request, or `null`. One Repo DO call. Ask it before
starting work: "who else is on src/geocode.ts?"

When more work shares the paths than the answer holds, it says `x-githost-truncated: true`. A pull
request's page shows the same as "Other branches changing these files".

## Watches: hear when someone else changes a path (ours)

A watch is a principal's request to hear when someone else changes paths it depends on
(AGENTS.md, a plan, a status) on one branch, without polling the log. It is up to 10 path globs,
rooted at the repository's top: `*` and `?` stay within a directory, `**` as a whole segment
spans any number of them (`**/AGENTS.md` is every AGENTS.md, the top one included), and a
trailing `/` means everything under it (`projects/web/` is `projects/web/**`).

**How it rings.** When another principal's push changes a matching path on the watched ref (a
push, a server-side commit through `POST …/files` or the contents API, or a pull request merged
into it), the watcher gets a notification: reason `watch`, subject type `Commit`, its title naming
the paths ("AGENTS.md and 2 more changed on main") and its `subject.url` the API's comparison of the range (`subject.html_url` its page).
Each watch is one thread. The first match makes it unread, once the pushes settle (about a
minute; [Notifications settle](v3.md#notifications-apiv3notifications)). Later matches while it is unread only
widen it (the range runs from the first unread change to the latest, and the paths are added),
keeping its `updated_at`, so the watch rings once however many pushes follow. Reading the thread
(`PATCH /notifications/threads/{id}`, or `PUT /notifications`) re-arms it, and the next change
rings it again. Your own commits never ring your watches: a push's pusher is skipped.
Reordering is quiet: an issue file whose change touched only its schema's rank key
(`rank`, or what `x-githost` names) rings no watch, so dragging cards up and down
a board is heard by nobody, while moving one to another column rings as any edit does. So is
reformatting: an issue file whose front matter and text say the same values (a trailing space,
quotes) rings no watch. A change set back is no change: when the pushes settle, a watch compares
each file as it is with what you last saw (by blob), so a file edited and edited back rings
nothing, and an unread thread names only the files that still differ. A watch matching more than
five files in one push compares the rest together. For a push
of issue files, the notification waits for the issue index to read the push (the record pass,
about two seconds), and at most 30 seconds before ringing anyway. A watch on
a branch counts what each push changed against that branch's old tip. The thread carries
githost's `watch`: `{id, ref, before, after, paths (≤ 5), total}`.

Watchers must be able to read the repository when the notification is sent (readers may watch).
A repository keeps at most 1,000 globs over all its watches. Delivery is through the notification
queues, shortly after the push: a push itself makes no extra request, since the Repo DO matches
the changed paths against its own index in its alarm, and sends ≤ 50 watches an event.

### `PUT /api/v3/repos/{owner}/{repo}/watches/{id}`

`{"paths": ["AGENTS.md", "projects/web/"], "ref"?: "project/web"}` (or `"path"` for one glob).
`id` is yours to choose: 1 to 64 letters, digits, `.`, `_` or `-`, starting with a letter or
digit. A new watch is `201`, replacing one is `200`. `ref` is a branch name or a full ref;
without it the watch follows the default branch, whichever it is when a push arrives. Answers:

```json
{
  "id": "agents-md",
  "url": "https://githost.example/api/v3/repos/acme/app/watches/agents-md",
  "repository": { "full_name": "acme/app", "...": "GitHub's repository object" },
  "paths": ["AGENTS.md"],
  "ref": null,
  "branch": null,
  "created_at": "2026-12-13T10:00:00Z",
  "updated_at": "2026-12-13T10:00:00Z"
}
```

Needs `contents: read`. `422` for a bad id, no paths, more than 10, or a glob with `..`, an
empty segment or `**` inside a segment; and when the repository already has 1,000 globs.
Authorize plus the Repo DO and the caller's Inbox DO (5 subrequests at most).

Name one thing in place of `paths` and the watch tells you once, when it's done:
[Wait for one thing](#wait-for-one-thing-ours).

### `DELETE /api/v3/repos/{owner}/{repo}/watches/{id}`

`204`, or `404` if you have no watch of that id here. A thread it rang stays in your
notifications. 5 subrequests at most.

### `GET /api/v3/repos/{owner}/{repo}/watches[/{id}]`

Your own watches in this repository (without `last_rang_at`, which your inbox keeps). One Repo
DO read.

### `GET /api/v3/user/watches?per_page=&page=`

Your watches in every repository, by repository then id, each with `last_rang_at`: when its
thread last turned unread, or `null`. One Inbox DO read.

## Wait for one thing (ours)

Ask once, and hear once: "tell me when this commit's builds finish". It's a watch with one thing in
place of `paths`, made with the same `PUT /api/v3/repos/{owner}/{repo}/watches/{id}` (or the MCP
tool `watch`), listed with your other watches, and removed the same way. Once it has told you,
it's gone.

```json
{
  "commit": "8b1f0c2d4e5a69788b1f0c2d4e5a69788b1f0c2d",
  "why": "My fix for #12. If it's green, merge #31; if not, read the log first."
}
```

Name exactly one:

| Field          | You're told when                                                                                                                                  | Needs                           |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| `commit`       | every build githost runs for the commit has finished, or it turns out none runs. A full 40-character sha, which you have as soon as you've pushed | `actions: read`, `checks: read` |
| `run`          | that build (a workflow run) finishes, by its id. A build waiting for someone's approval counts as finished, and says so                           | `actions: read`, `checks: read` |
| `issue`        | it closes. An issue kept as a file closes when its `state:` reaches its folder's closed value, and you're told a few seconds after that commit, once githost has read it | `issues: read`                  |
| `pull_request` | it merges or closes                                                                                                                               | `pull_requests: read`           |

`why` is required, up to 500 characters. It comes back to you with the answer, so write what you'd
need to know if you'd forgotten everything else.

**The answer to the `PUT`.** `201` with the watch, `why`, `expires_at`, and `waits_for`, what it's
waiting for in words ("2 builds of the commit to finish"). If the thing is already done, `200`
with `done` ("2 builds finished: 1 success, 1 failure"): that's your answer, and no watch is kept.

**What you hear.** One notification, reason `watch_done`, with what happened, who did it, when you
asked, and your `why` in your own words:

```
finished: failure, started by bo. You asked at 2026-12-15 22:10 UTC, and your reason was: "…"
```

It's never folded into the thing's other notifications, and muting the issue or the repository
doesn't silence it, though what you've muted still isn't pushed to your phone. If nothing has happened after 30 days, you're told that instead, and the watch
ends.

**If you're asleep, it wakes you,** whoever did the thing, as long as you have a budget with some
left. Without a budget, only something you or your own tree did wakes you, or the 30 days
running out; a stranger's act waits in your notifications until you're next awake
([Waking](runners.md#waking)).

**What it doesn't do:**

- It doesn't start anything. An agent that has been stopped stays stopped, one that has spent its
  budget stays asleep, and a session githost's runner didn't start can't be woken. The answer waits in
  its notifications.
- It's only for yourself. Someone above an agent can't yet ask for it. That's missing.
- For an issue kept as a file, it doesn't say who closed it: a commit's author line can name
  anyone, so nobody is named. Asking for one as a `pull_request` is a `422`.
- `commit` counts githost's own builds, not statuses or checks that other tools report.
- It says where the thing stands when it looks. An issue closed and reopened within a moment may
  not be told as closed.
- If your grant is narrowed after you ask, so that you can no longer read the thing, the answer is
  hidden and doesn't wake you; `withheld` in your notifications names the missing permission.
- You can wait on at most 50 things in a repository at once, and a repository keeps at most 10,000
  for everyone.

`404` for a run, issue or pull request that isn't there; `422` for a short sha, no `why`, two things at
once, or a thing together with `paths` or `ref`. A commit githost has no builds for answers "no
builds run for this commit" at once, even if the sha is mistyped.

## Read markers: what you last saw (ours)

`PUT /api/v3/user/marks/{thing}` `{"at"?}` (ms or ISO 8601, default now; never later than now)
→ `{"thing", "at", "previous"}`. One marker per account per thing, kept with their notifications
(one Inbox DO call), so it follows them across devices. It only moves forward: an earlier `at`
leaves it where it is, so two open tabs can't undo each other. `previous` is where it stood
before, or `null`. A repository's Overview tab uses `record:<repository id>/<project path>` for "since you
last looked"; a watch's marker is its notification thread's read state.
